import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const areas = {
    'field-east': 'east-field', 'field-west': 'west-field', 'field-barn': 'barn-field',
    greenhouse: 'main-house', 'greenhouse-nursery': 'nursery',
};

function portNumber(value) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use a port between 1024 and 65535.');
    return port;
}

async function available(port) {
    await new Promise((resolve, reject) => {
        const socket = createServer();
        socket.once('error', () => reject(new Error(`Local port ${port} is occupied. Stop the service using it and try again.`)));
        socket.listen(port, '127.0.0.1', () => socket.close(resolve));
    });
}

async function prepare(directory, gatewayPort, brokerPort, monitorPort) {
    const ports = [gatewayPort, brokerPort, ...(monitorPort === undefined ? [] : [monitorPort])];
    if (new Set(ports).size !== ports.length) throw new Error('The gateway, MQTT broker and monitor need different ports.');
    await Promise.all(ports.map(available));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const configFile = join(directory, 'broker.local.json');
    let previous = {};
    try { previous = JSON.parse(await readFile(configFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('The local broker settings are invalid.'); }

    const accounts = ['gateway', ...Object.keys(areas), 'qemu-east'];
    const passwords = {};
    for (const account of accounts) {
        const saved = previous.passwords?.[account];
        if (saved !== undefined && (typeof saved !== 'string' || !/^[0-9a-f]{48}$/i.test(saved))) {
            throw new Error('The local broker contains invalid credentials.');
        }
        passwords[account] = saved ?? randomBytes(24).toString('hex');
    }

    const temporaryPasswords = join(directory, `mqtt.passwords.pending-${process.pid}`);
    try {
        await writeFile(temporaryPasswords, accounts.map(name => `${name}:${passwords[name]}\n`).join(''), { mode: 0o600, flag: 'wx' });
        const result = spawnSync('mosquitto_passwd', ['-U', temporaryPasswords], { stdio: 'ignore' });
        if (result.status !== 0) throw new Error('Unable to prepare Mosquitto credentials. Check that mosquitto_passwd is installed.');
        await rename(temporaryPasswords, join(directory, 'mqtt.passwords'));
    } finally {
        await unlink(temporaryPasswords).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }

    const mqttConfig = [
        `listener ${brokerPort} 127.0.0.1`, 'protocol mqtt', 'allow_anonymous false',
        'password_file mqtt.passwords', 'acl_file mqtt.acl', 'persistence false',
        'log_dest stdout', 'log_type error', 'log_type warning', 'log_type notice',
        'max_packet_size 8192', 'max_queued_messages 40', '',
    ];
    const acl = [
        'user gateway', 'topic readwrite farm/#',
        ...Object.entries(areas).flatMap(([id, area]) => ['', `user ${id}`, `topic read farm/${area}/sample`,
            `topic write farm/${area}/decision`, `topic write farm/${area}/status`]),
        '', 'user qemu-east', 'topic read farm/east-field/sample',
        'topic write farm/east-field/qemu/decision', 'topic write farm/east-field/qemu/status', '',
    ];
    await writeFile(join(directory, 'mqtt.acl'), acl.join('\n'), { mode: 0o600 });
    await writeFile(join(directory, 'mosquitto.conf'), mqttConfig.join('\n'), { mode: 0o600 });
    const tempConfig = `${configFile}.pending-${process.pid}`;
    try {
        await writeFile(tempConfig, JSON.stringify({ gatewayPort, brokerPort, passwords }), { mode: 0o600, flag: 'wx' });
        await rename(tempConfig, configFile);
    } finally {
        await unlink(tempConfig).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
}

try {
    const [, , directory, gatewayPort, brokerPort, monitorPort] = process.argv;
    if (!directory) throw new Error('A local runtime directory is required.');
    await prepare(directory, portNumber(gatewayPort), portNumber(brokerPort), monitorPort === undefined ? undefined : portNumber(monitorPort));
} catch (error) {
    console.error(`Smart Farm setup: ${error.message}`);
    process.exitCode = 1;
}
