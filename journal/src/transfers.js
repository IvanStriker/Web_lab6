const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify');

const { HttpError, json } = require('./http');

const studentColumns = ['id', 'name', 'group', 'dormitory', 'room', 'moveinDate', 'country', 'notes', 'revision'];
const userColumns = ['username', 'email', 'role', 'password'];
const numbers = ['id', 'dormitory', 'room'];
const fileLimit = 20 * 1024 * 1024;
const activeImportLimit = 4;
const exportLimit = 4;

async function* snapshotLines(body) {
    let pending = '';
    for await (const chunk of Readable.fromWeb(body).setEncoding('utf8')) {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop();
        yield* lines;
    }
    if (pending) throw new Error('Неполная строка снимка');
}

function transfers({ java, relaySecret, sendProgress }) {
    const importingOwners = new Set();
    const activeExports = new Set();

    function parseStudent(row, allowEditing, record) {
        const { revision, ...student } = row;
        for (const field of numbers) {
            if (student[field] === '' && field !== 'id') student[field] = null;
            else if (/^\d+$/.test(student[field]) && Number(student[field]) <= 2147483647) {
                student[field] = Number(student[field]);
            } else throw new HttpError(422, 'Некорректное число в ' + field, record);
        }
        for (const field of ['moveinDate', 'country', 'notes']) student[field] ||= null;
        return { student, revision: allowEditing && revision ? revision : null };
    }

    function parseUser(row, record) {
        const { username, email, password } = row;
        const role = row.role.trim();
        if (!['ADMIN', 'USER'].includes(role)) throw new HttpError(422, 'Ожидается роль ADMIN или USER', record);
        return { username: username.trim(), email: email.trim(), password: password || null, role };
    }

    async function importCsv(req, users, allowEditing, authorization, maxBytes, report) {
        let bytes = 0;
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

        function decode(chunk, stream) {
            try {
                return decoder.decode(chunk, { stream });
            } catch {
                throw new HttpError(422, 'CSV должен быть в корректной кодировке UTF-8');
            }
        }

        async function* upload() {
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
                bytes += chunk.length;
                if (bytes > maxBytes) throw new HttpError(413, 'Превышен допустимый размер CSV');
                report(bytes, Number(req.headers['content-length']));
                yield decode(chunk, true);
            }
            yield decode(undefined, false);
        }
        const columns = users ? userColumns : studentColumns;
        const maxRows = users ? 100 : 20000;
        const parser = parse({
            bom: true,
            max_record_size: 16384,
            skip_empty_lines: true,
            columns: header => {
                if (header.length !== columns.length || new Set(header).size !== columns.length ||
                    header.some(name => !columns.includes(name))) {
                    throw new HttpError(422, 'Ожидаются заголовки: ' + columns.join(','));
                }
                return header;
            },
        });
        const batch = [];
        const seen = new Set();
        try {
            await pipeline(upload(), parser, async rows => {
                for await (const row of rows) {
                    const record = batch.length + 2;
                    if (batch.length >= maxRows) throw new HttpError(422, 'Предел CSV — ' + maxRows + ' записей', record);
                    const data = users ? parseUser(row, record) : parseStudent(row, allowEditing, record);
                    const key = users ? data.username : data.student.id;
                    if (seen.has(key)) throw new HttpError(409, 'Дубликат в CSV: ' + key, record);
                    seen.add(key);
                    batch.push(data);
                }
            });
        } catch (error) {
            if (error.code?.startsWith('CSV_')) throw new HttpError(422, 'Некорректный формат CSV', error.records + 2);
            throw error;
        }
        if (!batch.length) throw new HttpError(422, 'В CSV нет записей');
        const endpoint = users ? '/journal-support/users-csv' : '/journal-support/csv';
        const response = await java(endpoint + '?allowEditing=' + allowEditing, authorization, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Journal-Secret': relaySecret },
            body: JSON.stringify(batch),
            timeout: users ? 120000 : 60000,
        });
        const { saved } = await response.json();
        return { saved, unchanged: batch.length - saved };
    }

    async function exportCsv(res, { owner, authorization }, entity, report) {
        if (activeExports.size >= exportLimit || activeExports.has(owner)) {
            throw new HttpError(429, 'Слишком много одновременных выгрузок');
        }
        activeExports.add(owner);
        const users = entity === 'users';
        const endpoint = users ? '/journal-support/users-csv' : '/journal-support/csv';
        const columns = users ? userColumns : studentColumns;
        const disconnect = new AbortController();
        const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(10 * 60 * 1000)]);
        const abort = () => disconnect.abort();
        res.on('close', abort);
        try {
            const response = await java(endpoint, authorization, { signal, timeout: 600000 });
            const lines = snapshotLines(response.body);
            const first = await lines.next();
            if (first.done || !/^\d+$/.test(first.value)) throw new Error('Нет размера снимка');
            const total = Number(first.value);
            async function* records() {
                let count = 0;
                for await (const line of lines) {
                    yield JSON.parse(line);
                    report(++count, total);
                }
                if (count !== total) throw new Error('Неполный снимок');
            }
            res.writeHead(200, {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': 'attachment; filename="' + entity + '.csv"',
                'Cache-Control': 'no-store',
                'X-Accel-Buffering': 'no',
                'X-CSV-Total-Rows': String(total),
            });
            await pipeline(records(), stringify({ header: true, columns }), res, { signal });
        } finally {
            disconnect.abort();
            res.off('close', abort);
            activeExports.delete(owner);
        }
    }

    return async (req, res, path, auth) => {
        const params = new URL(req.url, 'http://journal').searchParams;
        const entity = params.get('entity') || 'students';
        if (entity !== 'students' && entity !== 'users') throw new HttpError(400, 'Неизвестный тип CSV');
        const id = req.headers['x-transfer-id'];
        let lastPercent = -1;
        function report(done, total) {
            if (typeof id !== 'string' || id.length !== 36 || !(total > 0)) return;
            const percent = Math.min(100, Math.floor(100 * done / total));
            if (percent > lastPercent) {
                lastPercent = percent;
                sendProgress(auth.owner, id, percent);
            }
        }
        if (path === '/transfers/exports' && req.method === 'GET') {
            if (entity === 'users' && !auth.admin) throw new HttpError(403, 'Требуется роль ADMIN');
            await exportCsv(res, auth, entity, report);
            return true;
        }
        if (path !== '/transfers/imports' || req.method !== 'POST') return false;
        if (!auth.admin) throw new HttpError(403, 'Требуется роль ADMIN');
        if (importingOwners.size >= activeImportLimit || importingOwners.has(auth.owner)) {
            throw new HttpError(429, 'Дождитесь завершения текущего задания');
        }
        const maxBytes = entity === 'users' ? 256 * 1024 : fileLimit;
        const limitMessage = entity === 'users' ? 'Предел CSV — 256 КиБ' : 'Предел CSV — 20 МиБ';
        if (Number(req.headers['content-length']) > maxBytes) throw new HttpError(413, limitMessage);
        const allowEditing = params.get('allowEditing') === 'true';
        importingOwners.add(auth.owner);
        try {
            json(res, await importCsv(req, entity === 'users', allowEditing, auth.authorization, maxBytes, report));
        } finally {
            importingOwners.delete(auth.owner);
        }
        return true;
    };
}

module.exports = { transfers };
