
'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const config = {
    host: process.env.FTP_HOST,
    port: Number(process.env.FTP_PORT || 21),
    user: process.env.FTP_USER,
    pass: process.env.FTP_PASS,
    remoteDir: process.env.FTP_REMOTE_DIR || '/',
    localDir: process.env.FTP_LOCAL_DIR || '.',
    pasvHost: process.env.FTP_PASV_HOST || process.env.FTP_HOST,
    timeout: 60000
};

for (const [name, value] of Object.entries({
    FTP_HOST: config.host,
    FTP_USER: config.user,
    FTP_PASS: config.pass
})) {
    if (!value) throw new Error(`Missing ${name}`);
}

class FTPClient {
    constructor() {
        this.socket = null;
        this.buffer = '';
        this.multilineCode = null;
        this.multilineBuffer = [];
        this.responses = [];
        this.waiters = [];
        this.closed = false;
    }

    log(message) {
        console.log(`[FTP] ${message}`);
    }

    connectSocket(host, port) {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({
                host,
                port,
                timeout: config.timeout
            });

            const timer = setTimeout(() => {
                socket.destroy();
                reject(new Error(`Connection timeout: ${host}:${port}`));
            }, config.timeout);

            socket.once('connect', () => {
                clearTimeout(timer);
                socket.setTimeout(0);
                resolve(socket);
            });

            socket.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    async connect() {
        this.log(`Connecting to ${config.host}:${config.port}`);

        this.socket = await this.connectSocket(
            config.host,
            config.port
        );

        this.socket.setEncoding('utf8');
        this.socket.setKeepAlive(true);

        this.socket.on('data', data => this.parse(data));

        this.socket.on('error', error => {
            this.failAll(error);
        });

        this.socket.on('close', () => {
            if (!this.closed) {
                this.failAll(new Error('FTP control connection closed'));
            }
        });

        const greeting = await this.readResponse();

        this.check(greeting, [220], 'Server greeting');

        this.log('Server connected');

        const user = await this.command(
            `USER ${this.safe(config.user)}`
        );

        if (user.code === 331) {
            await this.command(
                `PASS ${this.safe(config.pass)}`,
                [230]
            );
        } else if (user.code !== 230) {
            throw new Error('FTP authentication failed');
        }

        await this.command('TYPE I', [200]);

        this.log('Authentication successful');
    }

    safe(value) {
        if (/[\r\n]/.test(String(value))) {
            throw new Error('Invalid FTP command value');
        }
        return String(value);
    }

    parse(data) {
        this.buffer += data;

        let index;

        while ((index = this.buffer.indexOf('\r\n')) !== -1) {
            const line = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + 2);

            this.processLine(line);
        }
    }

    processLine(line) {
        this.log(`SERVER: ${line}`);

        if (this.multilineCode !== null) {
            this.multilineBuffer.push(line);

            if (line.startsWith(`${this.multilineCode} `)) {
                const response = {
                    code: this.multilineCode,
                    text: this.multilineBuffer.join('\n')
                };

                this.multilineCode = null;
                this.multilineBuffer = [];

                this.deliver(response);
            }

            return;
        }

        const match = line.match(/^(\d{3})([- ])(.*)$/);

        if (!match) return;

        if (match[2] === '-') {
            this.multilineCode = match[1];
            this.multilineBuffer = [line];
            return;
        }

        this.deliver({
            code: Number(match[1]),
            text: line
        });
    }

    deliver(response) {
        const waiter = this.waiters.shift();

        if (waiter) {
            waiter(response);
        } else {
            this.responses.push(response);
        }
    }

    failAll(error) {
        while (this.waiters.length) {
            this.waiters.shift()(null, error);
        }
    }

    readResponse() {
        if (this.responses.length) {
            return Promise.resolve(this.responses.shift());
        }

        return new Promise((resolve, reject) => {
            const waiter = response => {
                clearTimeout(timer);

                if (!response) {
                    reject(new Error('FTP response unavailable'));
                } else {
                    resolve(response);
                }
            };

            const timer = setTimeout(() => {
                const index = this.waiters.indexOf(waiter);

                if (index !== -1) {
                    this.waiters.splice(index, 1);
                }

                reject(new Error(
                    'FTP response timeout: server did not respond within 60 seconds'
                ));
            }, config.timeout);

            this.waiters.push(waiter);
        });
    }

    check(response, expected, description) {
        if (!response || !expected.includes(response.code)) {
            throw new Error(
                `${description} failed: ${response?.text || 'No response'}`
            );
        }

        return response;
    }

    async command(command, expected = [200, 220, 230, 250, 257, 331, 350]) {
        this.safe(command);

        this.log(`CLIENT: ${command.startsWith('PASS ') ? 'PASS [hidden]' : command}`);

        this.socket.write(command + '\r\n');

        const response = await this.readResponse();

        return this.check(response, expected, command);
    }

    async passive() {
        let response;

        // Prefer Extended Passive Mode.
        try {
            response = await this.command('EPSV', [229]);

            const match = response.text.match(
                /\(\|\|\|(\d+)\|\)/
            );

            if (!match) throw new Error('Invalid EPSV response');

            const port = Number(match[1]);

            this.log(`EPSV data connection: ${config.host}:${port}`);

            return await this.connectSocket(config.host, port);

        } catch (error) {
            this.log(`EPSV unavailable: ${error.message}`);
            this.log('Trying PASV fallback');
        }

        // Traditional passive mode.
        response = await this.command('PASV', [227]);

        const match = response.text.match(
            /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/
        );

        if (!match) {
            throw new Error('Invalid PASV response');
        }

        const advertisedHost = match.slice(1, 5).join('.');
        const host = config.pasvHost || advertisedHost;

        const port =
            Number(match[5]) * 256 +
            Number(match[6]);

        this.log(`PASV advertised host: ${advertisedHost}`);
        this.log(`PASV connecting to: ${host}:${port}`);

        return await this.connectSocket(host, port);
    }

    async ensureDirectory(directory) {
        const parts = directory.split('/').filter(Boolean);

        await this.command('CWD /', [250]);

        for (const part of parts) {
            const safePart = this.safe(part);

            try {
                await this.command(`CWD ${safePart}`, [250]);
            } catch {
                this.log(`Creating directory: ${safePart}`);

                await this.command(`MKD ${safePart}`, [257, 250]);

                await this.command(`CWD ${safePart}`, [250]);
            }
        }
    }

    async upload(localFile, remoteFile) {
        this.log(`Preparing: ${remoteFile}`);

        const data = await this.passive();

        try {
            // Start the server-side file transfer.
            await this.command(
                `STOR ${this.safe(remoteFile)}`,
                [125, 150]
            );

            this.log(`Uploading: ${remoteFile}`);

            await pipeline(
                fs.createReadStream(localFile),
                data
            );

            this.log(`Data connection finished: ${remoteFile}`);

            // Wait for final server-side transfer confirmation.
            const finalResponse = await this.readResponse();

            this.check(
                finalResponse,
                [226, 250],
                'Upload completion'
            );

            this.log(`SUCCESS: ${remoteFile}`);

        } catch (error) {
            data.destroy();
            throw error;
        }
    }

    async close() {
        if (!this.socket || this.closed) return;

        try {
            await this.command('QUIT', [221]);
        } catch (error) {
            this.log(`QUIT: ${error.message}`);
        }

        this.closed = true;
        this.socket.end();
    }
}

function getFiles(directory) {
    return fs.readdirSync(directory, {
        withFileTypes: true
    }).flatMap(entry => {
        if (
            entry.name === '.git' ||
            entry.name === 'node_modules'
        ) {
            return [];
        }

        const full = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            return getFiles(full);
        }

        return entry.isFile() ? [full] : [];
    });
}

async function main() {
    const ftp = new FTPClient();

    try {
        const localRoot = path.resolve(config.localDir);

        if (!fs.existsSync(localRoot)) {
            throw new Error(`Local directory missing: ${localRoot}`);
        }

        console.log('===================================');
        console.log(' CUSTOM FTP DEPLOYMENT');
        console.log('===================================');

        console.log('Host:', config.host);
        console.log('Port:', config.port);
        console.log('Remote:', config.remoteDir);
        console.log('Local:', localRoot);

        await ftp.connect();

        const files = getFiles(localRoot);

        console.log(`Files found: ${files.length}`);

        let uploaded = 0;

        for (const file of files) {
            const relative = path.relative(
                localRoot,
                file
            ).split(path.sep).join('/');

            const remote = path.posix.join(
                config.remoteDir,
                relative
            );

            const remoteDirectory = path.posix.dirname(remote);

            await ftp.ensureDirectory(remoteDirectory);

            await ftp.upload(file, remote);

            uploaded++;

            console.log(
                `Progress: ${uploaded}/${files.length}`
            );
        }

        console.log('===================================');
        console.log(`DEPLOYMENT COMPLETE: ${uploaded} files`);
        console.log('===================================');

    } finally {
        await ftp.close();
    }
}

main().catch(error => {
    console.error('\nFTP DEPLOYMENT FAILED');
    console.error(error.stack || error);
    process.exitCode = 1;
});
