const catalog = [
    ['field-east', 'East field'],
    ['field-west', 'West field'],
    ['field-barn', 'Barn field'],
    ['greenhouse', 'Berry Glasshouse'],
    ['greenhouse-nursery', 'Seedling House'],
];
const sources = {
    'native-esp32-core': 'Native ESP32 decision core',
    'wokwi-esp32-serial': 'Wokwi ESP32 via serial',
    'wokwi-esp32-wifi': 'Wokwi ESP32 via Wi-Fi',
    'wokwi-esp32-browser': 'Wokwi ESP32 browser controller',
    'esp32-qemu-serial': 'Local ESP32 emulator',
};
const controllers = document.querySelector('#controllers');
const template = document.querySelector('#controller-card');
const status = document.querySelector('#status');
const wokwi = document.querySelector('#wokwi-link');
const time = new Intl.DateTimeFormat([], { hour: 'numeric', minute: 'numeric', second: 'numeric' });

function updateText(element, text) {
    if (element.textContent !== text) element.textContent = text;
}

const keys = ['name', 'source', 'connection', 'soil', 'moisture', 'temp', 'humidity', 'daylight', 'rain', 'tank', 'flow',
    'nutrients', 'nitrogen', 'phosphorus', 'potassium', 'plots', 'summary', 'probes',
    'reason', 'irrigation', 'ventilation', 'lighting'];
const cards = new Map(catalog.map(([id, name]) => {
    const card = template.content.firstElementChild.cloneNode(true);
    const nodes = Object.fromEntries(keys.map(key => [key, card.querySelector(`[data-${key}]`)]));
    nodes.name.textContent = name;
    const greenhouse = id.startsWith('greenhouse');
    nodes.humidity.parentElement.hidden = !greenhouse;
    nodes.daylight.parentElement.hidden = !greenhouse;
    nodes.rain.parentElement.hidden = greenhouse;
    nodes.ventilation.hidden = !greenhouse;
    controllers.append(card);
    return [id, nodes];
}));

function format(number, unit, decimals = 1) {
    return Number.isFinite(number) ? `${number.toFixed(decimals)}${unit}` : '—';
}

const nutrients = ['nitrogen', 'phosphorus', 'potassium'];
function renderNutrients(nodes, sensor, probes) {
    nodes.nutrients.hidden = !probes.length && !nutrients.some(name => sensor?.[name + 'MgKg'] !== undefined);
    for (const name of nutrients) updateText(nodes[name], format(sensor?.[name + 'MgKg'], ''));
    nodes.plots.hidden = !probes.length;
    const planted = probes.filter(probe => probe.crop !== 'none').length;
    updateText(nodes.summary, `Probe details · ${planted} of ${probes.length} plots planted`);
    const table = nodes.probes;
    while (table.rows.length > probes.length) table.deleteRow(-1);
    probes.forEach((probe, i) => {
        const row = table.rows[i] ?? table.insertRow();
        if (!row.cells.length) {
            row.append(document.createElement('th'));
            row.cells[0].scope = 'row';
            row.insertCell().append(document.createElement('strong'), document.createElement('small'));
            for (const name of nutrients) row.insertCell();
        }
        row.cells[0].title = probe.id;
        updateText(row.cells[0], probe.id.replace(/^.*-probe-/, ''));
        row.dataset.state = probe.state;
        const crop = probe.crop === 'none' ? 'Empty' : `${probe.crop} · ${probe.state}`;
        const progress = probe.crop === 'none' ? '' :
            `${format(probe.growthPct, '%', 0)} grown · ${format(probe.healthPct, '%', 0)} health`;
        updateText(row.cells[1].firstChild, crop);
        updateText(row.cells[1].lastChild, progress);
        nutrients.forEach((name, n) => updateText(row.cells[n + 2], format(probe[name + 'MgKg'], '')));
    });
}

function render(state) {
    updateText(document.querySelector('#gateway'), state?.gateway ? 'Online' : 'Offline');
    updateText(document.querySelector('#broker'), state?.broker ? 'Online' : 'Offline');
    const activeLink = state?.wokwiUrl;
    wokwi.hidden = !activeLink;
    if (activeLink) wokwi.href = activeLink;
    let latest = 0;
    let connected = 0;
    for (const [id, nodes] of cards) {
        const current = state?.controllers?.[id];
        const sensor = current?.sensor;
        const decision = current?.decision;
        const readings = [sensor?.soilA, sensor?.soilB].filter(Number.isFinite);
        const soil = readings.length ? readings.reduce((sum, value) => sum + value, 0) / readings.length : null;
        const connection = current?.status ?? 'offline';
        updateText(nodes.source, sources[current?.source] ?? 'Awaiting controller');
        updateText(nodes.connection, { online: 'Online', stale: 'Stale', offline: 'Offline' }[connection]);
        nodes.connection.dataset.state = connection;
        updateText(nodes.soil, format(soil, '%', 0));
        nodes.moisture.hidden = soil === null;
        if (soil !== null) nodes.moisture.value = soil;
        updateText(nodes.temp, format(sensor?.temperatureC, ' °C'));
        updateText(nodes.humidity, format(sensor?.humidityPct, '%'));
        updateText(nodes.daylight, format(sensor?.sunPct, '%'));
        updateText(nodes.rain, format(sensor?.rainMmH, ' mm/h'));
        updateText(nodes.tank, format(sensor?.tankPct, '%', 0));
        updateText(nodes.flow, format(sensor?.flowLpm, ' L/min'));
        renderNutrients(nodes, sensor, current?.probes ?? []);
        const reason = decision?.reason?.replaceAll('_', ' ');
        updateText(nodes.reason, reason ? reason[0].toUpperCase() + reason.slice(1) : 'Waiting for a fresh decision');
        for (const [key, label] of [['irrigation', 'Irrigation'], ['ventilation', 'Ventilation'], ['lighting', 'Lighting']]) {
            const active = decision?.[key] === true;
            nodes[key].dataset.active = String(active);
            updateText(nodes[key], `${label} ${decision ? active ? 'on' : 'off' : '—'}`);
        }
        if (current?.updatedAt > 0) latest = Math.max(latest, current.updatedAt);
        if (connection === 'online') connected += 1;
    }
    const connectionSummary = !state?.gateway ? 'Waiting for the Node-RED gateway.'
        : `${connected} of ${cards.size} controllers online${latest ? ` · Last reading ${time.format(latest)}` : ''}`;
    updateText(status, connectionSummary);
}

async function refresh() {
    try {
        const response = await fetch('/api/status', { signal: AbortSignal.timeout(3500) });
        render(await response.json());
    } catch {
        render(null);
    } finally {
        setTimeout(refresh, 2000);
    }
}

render(null);
void refresh();
