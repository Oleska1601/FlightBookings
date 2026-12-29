const $ = id => document.getElementById(id);
let planes = [];
let flights = [];
let editingFlight = null;
let editingBooking = null;

async function api(url, method = 'GET', data) {
    const options = { method };
    if (data !== undefined) {
        options.headers = { 'Content-Type': 'application/json' };
        options.body = JSON.stringify(data);
    }
    const response = await fetch('/api' + url, options);
    if (response.status === 204) return;
    const result = await response.json();
    if (!response.ok) throw new Error(result.message);
    return result;
}

function warn(element, message = '') {
    element.textContent = message;
    element.hidden = !message;
}

function formatDate(value) {
    return new Date(value).toLocaleString('ru-RU', {
        dateStyle: 'short',
        timeStyle: 'short'
    });
}

function arrival(flight) {
    return new Date(flight.departure).getTime() + flight.duration * 60000;
}

function dateInputValue(value) {
    const date = new Date(value);
    const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return localDate.toISOString().slice(0, 16);
}

function button(text, handler, className = 'secondary') {
    const element = document.createElement('button');
    element.type = 'button';
    const icons = {
        'Изменить': 'edit.svg',
        'Удалить': 'delete.svg',
        'Перенести': 'transfer.svg'
    };

    if (icons[text]) {
        const image = document.createElement('img');
        image.src = '/assets/' + icons[text];
        image.alt = '';
        element.append(image);
    }
    element.append(text);
    element.className = className;
    element.addEventListener('click', handler);
    return element;
}

function canBook(flight) {
    return new Date(flight.departure).getTime() >= Date.now();
}

function renderFlights(lists) {
    const container = $('flights');
    container.replaceChildren();
    $('add-booking').disabled = !flights.some(canBook);

    if (!lists.length) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'Нет рейсов. Добавьте первый рейс.';
        container.append(empty);
    }

    for (const { flight, bookings } of lists) {
        const card = $('flight-template').content.firstElementChild.cloneNode(true);
        card.querySelector('.flight-destination').textContent = flight.destination;
        card.querySelector('.flight-id').textContent = `ID: ${flight.id}`;
        card.querySelector('.flight-departure').textContent = formatDate(flight.departure);
        card.querySelector('.flight-arrival').textContent = formatDate(arrival(flight));
        card.querySelector('.flight-duration').textContent = `${flight.duration} мин`;
        card.querySelector('.flight-plane').textContent = flight.planeName;
        card.querySelector('.flight-seats').textContent =
            `Свободных мест: ${flight.capacity - flight.booked} из ${flight.capacity}`;

        card.querySelector('.flight-actions').append(
            button('Изменить', () => openFlight(flight)),
            button('Удалить', () => removeFlight(flight), 'danger')
        );

        const addButton = card.querySelector('.add-booking');
        addButton.addEventListener('click', () => openBooking(null, 'create', flight.id));
        addButton.disabled = !canBook(flight);
        if (addButton.disabled) addButton.title = 'Рейс уже вылетел';

        card.querySelector('.booking-title').textContent = `Бронирования (${bookings.length})`;
        renderBookings(card.querySelector('.booking-list'), bookings);
        container.append(card);
    }
}

function renderBookings(list, bookings) {
    for (const booking of bookings) {
        const item = $('booking-template').content.firstElementChild.cloneNode(true);
        item.querySelector('.booking-name').textContent = booking.fullName;
        item.querySelector('.booking-id').textContent = `ID: ${booking.id}`;
        item.querySelector('.booking-actions').append(
            button('Изменить', () => openBooking(booking, 'edit')),
            button('Перенести', () => openBooking(booking, 'move')),
            button('Удалить', () => removeBooking(booking), 'danger')
        );
        list.append(item);
    }

    if (!bookings.length) {
        const empty = document.createElement('li');
        empty.className = 'empty-bookings';
        empty.textContent = 'Нет броней.';
        list.append(empty);
    }
}

async function refresh() {
    flights = await api('/flights');
    const lists = await Promise.all(flights.map(async flight => {
        const bookings = await api(`/flights/${flight.id}/bookings`);
        return { flight, bookings };
    }));
    renderFlights(lists);
}

function option(select, value, text) {
    select.add(new Option(text, value));
}

function openFlight(flight = null) {
    editingFlight = flight;
    $('flight-form').reset();
    $('flight-title').textContent = flight ? 'Редактирование рейса' : 'Новый рейс';
    $('flight-id-label').hidden = !flight;
    $('flight-id').value = flight?.id || '';
    const departure = $('departure');
    departure.value = flight ? dateInputValue(flight.departure) : '';
    departure.removeAttribute('max');
    // Для уже прошедшего рейса разрешаем оставить прежнюю дату при редактировании.
    departure.min = flight && new Date(flight.departure).getTime() < Date.now()
        ? ''
        : dateInputValue(Math.ceil(Date.now() / 60000) * 60000);
    $('duration').value = flight?.duration ?? 120;
    $('destination').value = flight?.destination || '';
    const select = $('plane');
    select.replaceChildren();
    for (const plane of planes) option(select, plane.id, `${plane.name} (${plane.capacity})`);
    if (flight) select.value = flight.planeId;
    warn($('flight-error'));
    $('flight-dialog').showModal();
}

$('flight-form').addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.submitter;
    submit.disabled = true;
    warn($('flight-error'));
    try {
        const input = $('departure').value;
        const departure = editingFlight && input === dateInputValue(editingFlight.departure)
            ? editingFlight.departure
            : new Date(input).toISOString();
        const data = {
            departure,
            duration: Number($('duration').value),
            destination: $('destination').value,
            planeId: $('plane').value
        };
        if (editingFlight) {
            await api(`/flights/${editingFlight.id}`, 'PUT', data);
        } else {
            await api('/flights', 'POST', data);
        }
    } catch (error) {
        warn($('flight-error'), error.message);
        submit.disabled = false;
        return;
    }
    $('flight-dialog').close();
    submit.disabled = false;
    try { await refresh(); }
    catch (error) { warn($('notice'), error.message); }
});

async function removeFlight(flight) {
    if (!confirm(`Удалить рейс «${flight.destination}» вместе со всеми его бронями?`)) return;
    warn($('notice'));
    try {
        await api(`/flights/${flight.id}`, 'DELETE');
        await refresh();
    } catch (error) { warn($('notice'), error.message); }
}

function openBooking(booking = null, mode = 'create', flightId = '') {
    editingBooking = booking;
    $('booking-form').reset();
    $('booking-title').textContent = mode === 'move'
        ? 'Перенос брони'
        : mode === 'edit' ? 'Редактирование брони' : 'Новая бронь';
    $('booking-id-label').hidden = !booking;
    $('booking-id').value = booking?.id || '';
    $('full-name').value = booking?.fullName || '';
    $('full-name').readOnly = mode === 'move';

    const select = $('booking-flight');
    const source = $('booking-source');
    const current = flights.find(f => f.id === booking?.flightId);
    const isEdit = mode === 'edit';
    select.replaceChildren();
    select.disabled = isEdit;
    $('booking-flight-label').hidden = isEdit;
    $('booking-flight-static-label').hidden = !isEdit;
    $('booking-flight-static').value = isEdit
        ? `${current.destination} — ${formatDate(current.departure)}`
        : '';

    source.hidden = mode !== 'move';
    source.textContent = current
        ? `Текущий рейс: ${current.destination} — ${formatDate(current.departure)}`
        : '';

    const normalize = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
    let candidates = flights.filter(canBook);
    if (isEdit) {
        candidates = [];
    } else if (mode === 'move') {
        candidates = candidates.filter(f => f.id !== current.id &&
            normalize(f.destination) === normalize(current.destination));
    }

    if (mode !== 'edit') {
        option(select, '', 'Выберите рейс');
    }
    for (const flight of candidates) {
        const free = flight.capacity - flight.booked;
        option(select, flight.id, `${flight.destination} — ${formatDate(flight.departure)} (${flight.duration} мин, ${free} свободно)`);
    }

    select.value = flightId;
    const submit = $('booking-form').querySelector('button[type="submit"]');
    submit.disabled = !isEdit && candidates.length === 0;
    submit.textContent = mode === 'move' ? 'Перенести' : 'Сохранить';
    let message = '';
    if (!isEdit && !candidates.length) {
        message = mode === 'move'
            ? 'Нет другого рейса с таким же пунктом назначения и будущим временем вылета.'
            : 'Нет рейсов с будущим временем вылета.';
    }
    warn($('booking-error'), message);
    $('booking-dialog').showModal();
}

$('booking-form').addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.submitter;
    submit.disabled = true;
    warn($('booking-error'));
    try {
        const flightId = $('booking-flight').disabled
            ? editingBooking.flightId
            : $('booking-flight').value;
        const data = { fullName: $('full-name').value, flightId };
        if (editingBooking) {
            await api(`/bookings/${editingBooking.id}`, 'PUT', data);
        } else {
            await api(`/flights/${data.flightId}/bookings`, 'POST', data);
        }
    } catch (error) {
        warn($('booking-error'), error.message);
        submit.disabled = false;
        return;
    }
    $('booking-dialog').close();
    submit.disabled = false;
    try { await refresh(); }
    catch (error) { warn($('notice'), error.message); }
});

async function removeBooking(booking) {
    if (!confirm(`Удалить бронь пассажира «${booking.fullName}»?`)) return;
    warn($('notice'));
    try {
        await api(`/bookings/${booking.id}`, 'DELETE');
        await refresh();
    } catch (error) { warn($('notice'), error.message); }
}

$('add-flight').addEventListener('click', () => openFlight());
$('add-booking').addEventListener('click', () => openBooking());
for (const el of document.querySelectorAll('[data-close]')) {
    el.addEventListener('click', () => $(el.dataset.close).close());
}

async function init() {
    $('add-flight').disabled = true;
    try {
        planes = await api('/planes');
        await refresh();
        $('add-flight').disabled = false;
    } catch (error) { warn($('notice'), error.message); }
}

init();
