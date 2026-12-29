const http = require('node:http');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');


// Настройки подключения к MySQL
const mysql = require('mysql2/promise');
const { existsSync } = require('node:fs');

const envFile = join(__dirname, '.env');
if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
}

const database = process.env.DB_NAME || 'trvp016';
const options = {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    charset: 'utf8mb4',
    timezone: 'Z'
};

let pool;

async function initDatabase() {
    const connection = await mysql.createConnection(options);
    try {
        await connection.query(`CREATE DATABASE IF NOT EXISTS ${mysql.escapeId(database)} CHARACTER SET utf8mb4`);
    } finally {
        await connection.end();
    }

    pool = mysql.createPool({ ...options, database });

    await pool.query(`
        CREATE TABLE IF NOT EXISTS planes (
            id VARCHAR(36) PRIMARY KEY,
            name TEXT NOT NULL,
            capacity INTEGER NOT NULL CHECK (capacity > 0)
        ) ENGINE=InnoDB
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS flights (
            id VARCHAR(36) PRIMARY KEY,
            departure DATETIME(3) NOT NULL,
            destination TEXT NOT NULL,
            planeId VARCHAR(36) NOT NULL,
            duration BIGINT UNSIGNED NOT NULL DEFAULT 120 CHECK (duration >= 15),
            FOREIGN KEY (planeId) REFERENCES planes(id)
        ) ENGINE=InnoDB
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS bookings (
            id VARCHAR(36) PRIMARY KEY,
            fullName TEXT NOT NULL,
            flightId VARCHAR(36) NOT NULL,
            FOREIGN KEY (flightId) REFERENCES flights(id) ON DELETE CASCADE
        ) ENGINE=InnoDB
    `);

    await pool.query(`
        INSERT IGNORE INTO planes (id, name, capacity) VALUES
            ('P-01', 'Cessna 172', 3),
            ('P-02', 'Embraer E190', 100),
            ('P-03', 'Airbus A320', 180),
            ('P-04', 'Airbus A100', 1)
    `);
}

async function all(connection, sql, ...args) {
    const [rows] = await connection.execute(sql, args);
    return rows;
}

async function one(connection, sql, ...args) {
    const rows = await all(connection, sql, ...args);
    return rows[0];
}

async function run(connection, sql, ...args) {
    await connection.execute(sql, args);
}

// SQL-запросы
async function listPlanes(connection) {
    return await all(connection, 'SELECT * FROM planes ORDER BY id');
}

async function findPlane(connection, id) {
    return await one(connection, 'SELECT * FROM planes WHERE id = ?', id);
}

async function listFlights(connection) {
    return await all(connection, `
        SELECT f.*, p.name AS planeName, p.capacity,
            (SELECT COUNT(*) FROM bookings b WHERE b.flightId = f.id) AS booked
        FROM flights f JOIN planes p ON p.id = f.planeId
        ORDER BY f.departure, f.destination
    `);
}

async function findFlight(connection, id) {
    const flight = await one(connection, 'SELECT * FROM flights WHERE id = ?', id);
    if (flight) flight.departure = flight.departure.toISOString();
    return flight;
}

async function findFlightsByDeparture(connection, departure, excludeId) {
    return await all(connection, 'SELECT destination FROM flights WHERE departure = ? AND id != ?', new Date(departure), excludeId);
}

async function insertFlight(connection, flight) {
    await run(connection, 'INSERT INTO flights (id, departure, destination, planeId, duration) VALUES (?, ?, ?, ?, ?)',
        flight.id, new Date(flight.departure), flight.destination, flight.planeId, flight.duration);
    return flight;
}

async function updateFlightRecord(connection, flight) {
    await run(connection, 'UPDATE flights SET departure = ?, destination = ?, planeId = ?, duration = ? WHERE id = ?',
        new Date(flight.departure), flight.destination, flight.planeId, flight.duration, flight.id);
    return flight;
}

async function deleteFlightRecord(connection, id) {
    await run(connection, 'DELETE FROM flights WHERE id = ?', id);
}

async function findBookingsByFlight(connection, flightId) {
    return await all(connection, 'SELECT * FROM bookings WHERE flightId = ? ORDER BY fullName', flightId);
}

async function findBooking(connection, id) {
    return await one(connection, 'SELECT * FROM bookings WHERE id = ?', id);
}

async function findBookingsWithFlights(connection, excludeId) {
    return await all(connection, `
        SELECT b.fullName, f.departure, f.duration
        FROM bookings b
        JOIN flights f ON f.id = b.flightId
        WHERE b.id != ?
    `, excludeId);
}

async function countBookingsByFlight(connection, flightId, excludeId) {
    const row = await one(connection, 'SELECT COUNT(*) AS count FROM bookings WHERE flightId = ? AND id != ?',
        flightId, excludeId);
    return Number(row.count);
}

async function insertBooking(connection, booking) {
    await run(connection, 'INSERT INTO bookings VALUES (?, ?, ?)', booking.id, booking.fullName, booking.flightId);
    return booking;
}

async function updateBookingRecord(connection, booking) {
    await run(connection, 'UPDATE bookings SET fullName = ?, flightId = ? WHERE id = ?',
        booking.fullName, booking.flightId, booking.id);
    return booking;
}

async function deleteBookingRecord(connection, id) {
    await run(connection, 'DELETE FROM bookings WHERE id = ?', id);
}

// Общие проверки
function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

function clean(value, label) {
    if (typeof value !== 'string' || !value.trim()) {
        fail(400, `Заполните поле «${label}».`);
    }
    return value.trim().replace(/\s+/g, ' ');
}

const normalize = value => value.trim().replace(/\s+/g, ' ').toLowerCase();

async function getFlight(connection, id) {
    const flight = await findFlight(connection, id);
    if (!flight) fail(404, 'Рейс не найден.');
    return flight;
}

// Проверяем пересечение интервалов полёта одного пассажира.
async function checkPassenger(connection, fullName, departure, duration, excludeId = '') {
    const start = new Date(departure).getTime();
    const end = start + duration * 60000;

    const conflict = (await findBookingsWithFlights(connection, excludeId)).some(booking => {
        if (normalize(booking.fullName) !== normalize(fullName)) {
            return false;
        }

        const otherStart = new Date(booking.departure).getTime();
        const otherEnd = otherStart + booking.duration * 60000;

        return start < otherEnd && otherStart < end;
    });

    if (conflict) fail(409, 'У пассажира уже есть бронь на рейс, пересекающийся по времени.');
}

// Рейсы
async function validateFlight(connection, data, existing = null) {
    const id = existing?.id || '';
    const destination = clean(data.destination, 'Пункт назначения');
    const date = new Date(data.departure);
    if (typeof data.departure !== 'string' || !Number.isFinite(date.getTime())) {
        fail(400, 'Укажите корректные дату и время вылета.');
    }
    const departure = date.toISOString();
    if (date.getTime() < Date.now() && departure !== existing?.departure) {
        fail(400, 'Дата и время вылета не могут быть в прошлом.');
    }
    const duration = data.duration;
    if (!Number.isSafeInteger(duration) || duration < 15 ||
        !Number.isFinite(new Date(date.getTime() + duration * 60000).getTime())) {
        fail(400, 'Укажите корректную длительность полёта (не менее 15 минут).');
    }

    if (typeof data.planeId !== 'string') fail(400, 'Выберите самолёт.');
    const plane = await findPlane(connection, data.planeId);
    if (!plane) fail(400, 'Выберите самолёт из списка.');

    const duplicate = (await findFlightsByDeparture(connection, departure, id))
        .some(f => normalize(f.destination) === normalize(destination));
    if (duplicate) fail(409, 'Рейс с таким пунктом назначения и временем вылета уже существует.');

    // При изменении рейса проверяем ограничения его существующих броней.
    const bookings = await findBookingsByFlight(connection, id);
    if (bookings.length > plane.capacity) {
        fail(409, 'В выбранном самолёте недостаточно мест для существующих броней.');
    }
    for (const booking of bookings) {
        await checkPassenger(connection, booking.fullName, departure, duration, booking.id);
    }
    return { departure, destination, planeId: plane.id, duration };
}

async function createFlight(connection, data) {
    return await insertFlight(connection, { id: randomUUID(), ...await validateFlight(connection, data) });
}

async function updateFlight(connection, id, data) {
    const existing = await getFlight(connection, id);
    return await updateFlightRecord(connection, { id, ...await validateFlight(connection, data, existing) });
}

async function removeFlight(connection, id) {
    await getFlight(connection, id);
    await deleteFlightRecord(connection, id);
}

// Бронирования
async function getBooking(connection, id) {
    const booking = await findBooking(connection, id);
    if (!booking) fail(404, 'Бронь не найдена.');
    return booking;
}

async function validateBooking(connection, data, flightId, existing = null) {
    const fullName = clean(data.fullName, 'ФИО бронирующего');
    const words = fullName.split(' ');
    if (words.length !== 3 || !words.every(word => /^\p{L}+(?:[-'’]\p{L}+)*$/u.test(word))) {
        fail(400, 'ФИО должно состоять из трёх слов: фамилия, имя и отчество.');
    }
    const flight = await getFlight(connection, flightId);
    if ((!existing || existing.flightId !== flightId) &&
        new Date(flight.departure).getTime() < Date.now()) {
        fail(400, 'Нельзя забронировать рейс с прошедшим временем вылета.');
    }
    if (existing && existing.flightId !== flightId) {
        const previous = await getFlight(connection, existing.flightId);
        if (normalize(previous.destination) !== normalize(flight.destination)) {
            fail(409, 'Перенести бронь можно только на рейс с тем же пунктом назначения.');
        }
    }
    const { capacity } = await findPlane(connection, flight.planeId);
    const count = await countBookingsByFlight(connection, flightId, existing?.id || '');
    if (count >= capacity) fail(409, 'На выбранном рейсе нет свободных мест.');
    await checkPassenger(connection, fullName, flight.departure, flight.duration, existing?.id);
    return fullName;
}

async function listBookings(connection, flightId) {
    await getFlight(connection, flightId);
    return await findBookingsByFlight(connection, flightId);
}

async function createBooking(connection, flightId, data) {
    const fullName = await validateBooking(connection, data, flightId);
    return await insertBooking(connection, { id: randomUUID(), fullName, flightId });
}

async function updateBooking(connection, id, data) {
    const existing = await getBooking(connection, id);
    const flightId = data.flightId;
    if (typeof flightId !== 'string') fail(400, 'Выберите рейс.');
    const fullName = await validateBooking(connection, data, flightId, existing);
    return await updateBookingRecord(connection, { id, fullName, flightId });
}

async function removeBooking(connection, id) {
    await getBooking(connection, id);
    await deleteBookingRecord(connection, id);
}

// Маршруты API
const routes = [
    { method: 'GET', path: '/api/planes', handler: async connection => ({ status: 200, data: await listPlanes(connection) }) },
    { method: 'GET', path: '/api/flights', handler: async connection => ({ status: 200, data: await listFlights(connection) }) },
    { method: 'POST', path: '/api/flights', handler: async (connection, params, body) => ({ status: 201, data: await createFlight(connection, body) }) },
    { method: 'PUT', path: '/api/flights/:id', handler: async (connection, params, body) => ({ status: 200, data: await updateFlight(connection, params.id, body) }) },
    { method: 'DELETE', path: '/api/flights/:id', handler: async (connection, params) => {
        await removeFlight(connection, params.id);
        return { status: 204 };
    }},
    { method: 'GET', path: '/api/flights/:flightId/bookings', handler: async (connection, params) => ({ status: 200, data: await listBookings(connection, params.flightId) }) },
    { method: 'POST', path: '/api/flights/:flightId/bookings', handler: async (connection, params, body) => ({ status: 201, data: await createBooking(connection, params.flightId, body) }) },
    { method: 'PUT', path: '/api/bookings/:id', handler: async (connection, params, body) => ({ status: 200, data: await updateBooking(connection, params.id, body) }) },
    { method: 'DELETE', path: '/api/bookings/:id', handler: async (connection, params) => {
        await removeBooking(connection, params.id);
        return { status: 204 };
    }}
];

// Проверка и внесение изменений выполняются в одной транзакции.
async function executeRoute(route, params, body) {
    const connection = await pool.getConnection();
    const write = route.method !== 'GET';
    try {
        if (write) {
            await connection.beginTransaction();
            // Общая блокировка не даёт двум запросам одновременно занять одно место
            // или создать пересекающиеся брони на разных рейсах.
            await connection.query('SELECT id FROM planes ORDER BY id FOR UPDATE');
        }
        const result = await route.handler(connection, params, body);
        if (write) await connection.commit();
        return result;
    } catch (error) {
        if (write) await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

// HTTP-сервер
const staticFiles = {
    '/': ['index.html', 'text/html'],
    '/index.css': ['index.css', 'text/css'],
    '/index.js': ['index.js', 'text/javascript'],
    '/fonts/FiraSans-Regular.ttf': ['fonts/FiraSans-Regular.ttf', 'font/ttf'],
    '/assets/edit.svg': ['assets/edit.svg', 'image/svg+xml'],
    '/assets/delete.svg': ['assets/delete.svg', 'image/svg+xml'],
    '/assets/transfer.svg': ['assets/transfer.svg', 'image/svg+xml'],
    '/images/avatar.png': ['images/avatar.png', 'image/png']
};

// Читаем JSON из тела HTTP-запроса.
async function readBody(req) {
    req.setEncoding('utf8');
    let raw = '';
    for await (const chunk of req) {
        raw += chunk;
    }

    try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error();
        }
        return data;
    } catch {
        throw Object.assign(new Error('Некорректный JSON.'), { status: 400 });
    }
}

// Отправляем JSON и статус HTTP.
function json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(status === 204 ? undefined : JSON.stringify(data));
}

// Сопоставляем адрес запроса с маршрутом и извлекаем параметры.
function matchRoute(routePath, requestPath) {
    const routeParts = routePath.split('/');
    const requestParts = requestPath.split('/');

    if (routeParts.length !== requestParts.length) {
        return null;
    }

    const params = {};

    for (let i = 0; i < routeParts.length; i++) {
        if (routeParts[i].startsWith(':')) {
            if (!requestParts[i]) {
                return null;
            }

            const name = routeParts[i].slice(1);
            params[name] = requestParts[i];
        } else if (routeParts[i] !== requestParts[i]) {
            return null;
        }
    }

    return params;
}

const server = http.createServer(async (req, res) => {
    try {
        const path = new URL(req.url, 'http://localhost').pathname;
        const method = req.method;

        // Отдаём браузеру HTML, CSS и клиентский JavaScript.
        if (method === 'GET' && Object.hasOwn(staticFiles, path)) {
            const [file, type] = staticFiles[path];
            const content = await readFile(join(__dirname, 'public', file));
            res.writeHead(200, { 'Content-Type': type.startsWith('text/') ? type + '; charset=utf-8' : type });
            return res.end(content);
        }

        // Ищем маршрут по HTTP-методу и URL.
        for (const route of routes) {
            if (route.method !== method) continue;
            const params = matchRoute(route.path, path);
            if (params === null) continue;

            const body = method === 'POST' || method === 'PUT'
                ? await readBody(req)
                : undefined;

            const result = await executeRoute(route, params, body);
            return json(res, result.status, result.data);
        }

        return json(res, 404, { message: 'Ресурс не найден.' });
    } catch (error) {
        if (!error.status) console.error(error);
        return json(res, error.status || 500, {
            message: error.status ? error.message : 'Ошибка сервера.'
        });
    }
});

const port = Number(process.env.PORT || 3000);

initDatabase().then(() => {
    server.listen(port, () => console.log(`Сервер запущен: http://localhost:${port}`));
}).catch(error => {
    console.error('Ошибка подключения к MySQL:', error.message);
    process.exit(1);
});
