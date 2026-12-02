const { createReadStream, createWriteStream } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify');

const studentColumns = ['id', 'name', 'group', 'dormitory', 'room', 'moveinDate', 'country', 'notes', 'revision'];
const userColumns = ['username', 'email', 'role', 'password'];
const numbers = ['id', 'dormitory', 'room'];
const fileLimit = 20 * 1024 * 1024;
const jobLimit = 32;
const exportLimit = 4;

function transfers({ java, broadcast, json, HttpError, relaySecret }) {
    const jobs = new Map();
    const activeExports = new Set();

    function summary(job) {
        const { id, kind, entity, state, processed, succeeded, failed, progress, allowEditing, unchanged, errors } = job;
        return { id, kind, entity, state, processed, succeeded, failed, progress, allowEditing, unchanged, errors };
    }

    function publish(job) {
        const { errors, ...progress } = summary(job);
        broadcast({ type: 'transfer', job: progress }, job.owner);
    }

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

    async function importCsv(job, authorization, signal) {
        const users = job.entity === 'users';
        const columns = users ? userColumns : studentColumns;
        const maxRows = users ? 100 : 20000;
        const parser = parse({
            bom: true,
            info: true,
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
        const source = users ? Readable.from(job.chunks) : createReadStream(job.file);
        await pipeline(source, parser, async rows => {
            for await (const { record: row, info } of rows) {
                signal.throwIfAborted();
                const record = ++job.processed + 1;
                if (batch.length >= maxRows) throw new HttpError(422, 'Предел CSV — ' + maxRows + ' записей', record);
                const data = users ? parseUser(row, record) : parseStudent(row, job.allowEditing, record);
                const key = users ? data.username : data.student.id;
                if (seen.has(key)) throw new HttpError(409, 'Дубликат в CSV: ' + key, record);
                seen.add(key);
                batch.push(data);
                const progress = 50 + Math.min(40, Math.floor(40 * info.bytes / job.size));
                if (progress >= job.progress + 5) {
                    job.progress = progress;
                    publish(job);
                }
            }
        }, { signal });
        if (!batch.length) throw new HttpError(422, 'В CSV нет записей');
        job.progress = 95;
        publish(job);
        const endpoint = users ? '/journal-support/users-csv' : '/journal-support/csv';
        const response = await java(endpoint + '?allowEditing=' + job.allowEditing, authorization, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Journal-Secret': relaySecret },
            body: JSON.stringify(batch),
            signal,
            timeout: users ? 120000 : 60000,
        });
        job.succeeded = (await response.json()).saved;
        job.unchanged = job.processed - job.succeeded;
    }

    async function exportCsv(res, { owner, authorization }, entity) {
        if (activeExports.size >= exportLimit || activeExports.has(owner)) {
            throw new HttpError(429, 'Слишком много одновременных выгрузок');
        }
        activeExports.add(owner);
        const users = entity === 'users';
        const endpoint = users ? '/users' : '/requests';
        const columns = users ? userColumns : studentColumns;
        const disconnect = new AbortController();
        const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(10 * 60 * 1000)]);
        const abort = () => disconnect.abort();
        res.on('close', abort);
        const readPage = async page => {
            signal.throwIfAborted();
            const response = await java(endpoint + '?sort=id&size=100&page=' + page, authorization, { signal });
            return response.json();
        };
        try {
            const first = await readPage(1);
            async function* students() {
                let result = first;
                for (let page = 1; ; page++) {
                    for (const item of result.items) {
                        yield users ? { username: item.username, email: item.email, role: item.role, password: '' } : item;
                    }
                    if (page >= result.totalPages) break;
                    result = await readPage(page + 1);
                }
            }

            res.writeHead(200, {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': 'attachment; filename="' + entity + '.csv"',
                'Cache-Control': 'no-store',
                'X-Accel-Buffering': 'no',
                'X-CSV-Total-Rows': String(first.totalItems),
            });
            await pipeline(students(), stringify({ header: true, columns }), res, { signal });
        } finally {
            res.off('close', abort);
            activeExports.delete(owner);
        }
    }

    async function run(job, authorization) {
        job.state = 'running';
        publish(job);
        const signal = AbortSignal.timeout(10 * 60 * 1000);
        try {
            await importCsv(job, authorization, signal);
            job.state = 'completed';
            job.progress = 100;
        } catch (error) {
            job.state = 'failed';
            job.failed = 1;
            job.errors.push({ record: error.record ?? (error.records === undefined ? null : error.records + 2), message: error.message });
        } finally {
            delete job.chunks;
            if (job.dir) await rm(job.dir, { recursive: true, force: true }).catch(() => {});
            publish(job);
            setTimeout(() => jobs.delete(job.id), 30 * 60 * 1000).unref();
        }
    }

    return async (req, res, path, auth) => {
        const params = new URL(req.url, 'http://journal').searchParams;
        const entity = params.get('entity') || 'students';
        if (entity !== 'students' && entity !== 'users') throw new HttpError(400, 'Неизвестный тип CSV');
        if (path === '/transfers/exports' && req.method === 'GET') {
            if (entity === 'users' && !auth.admin) throw new HttpError(403, 'Требуется роль ADMIN');
            await exportCsv(res, auth, entity);
            return true;
        }
        const match = /^\/transfers\/imports(?:\/([0-9a-f-]{36}))?$/.exec(path);
        if (!match) return false;
        const [, id] = match;
        if (id && req.method === 'GET') {
            const job = jobs.get(id);
            if (!job || job.owner !== auth.owner || job.entity !== entity) throw new HttpError(404, 'Задание не найдено');
            if (job.entity === 'users' && !auth.admin) throw new HttpError(403, 'Требуется роль ADMIN');
            json(res, summary(job));
            return true;
        }
        if (id || req.method !== 'POST') return false;
        if (entity === 'users' && !auth.admin) throw new HttpError(403, 'Требуется роль ADMIN');
        const active = [...jobs.values()].filter(job => ['uploading', 'running'].includes(job.state));
        if (jobs.size >= jobLimit || active.length >= 4 || active.some(job => job.owner === auth.owner)) {
            throw new HttpError(429, 'Дождитесь завершения текущего задания');
        }
        const maxBytes = entity === 'users' ? 256 * 1024 : fileLimit;
        const limitMessage = entity === 'users' ? 'Предел CSV — 256 КиБ' : 'Предел CSV — 20 МиБ';
        if (Number(req.headers['content-length']) > maxBytes) throw new HttpError(413, limitMessage);
        const allowEditing = params.get('allowEditing') === 'true';
        const job = {
            id: randomUUID(), kind: 'imports', entity, allowEditing, owner: auth.owner, state: 'uploading',
            processed: 0, succeeded: 0, unchanged: 0, failed: 0, progress: 50, errors: [],
        };
        jobs.set(job.id, job);
        try {
            let destination;
            if (entity === 'users') {
                // User CSV may contain credentials, so keep the size-limited upload in memory.
                job.chunks = [];
                destination = new Writable({
                    write(chunk, encoding, done) {
                        job.chunks.push(chunk);
                        done();
                    },
                });
            } else {
                job.dir = await mkdtemp(join(tmpdir(), 'students-'));
                job.file = join(job.dir, 'students.csv');
                destination = createWriteStream(job.file);
            }
            let length = 0;
            const limit = new Transform({
                transform(chunk, encoding, done) {
                    length += chunk.length;
                    if (length > maxBytes) done(new HttpError(413, limitMessage));
                    else done(null, chunk);
                },
            });
            await pipeline(req.iterator({ destroyOnReturn: false }), limit, destination);
            job.size = length;
        } catch (error) {
            jobs.delete(job.id);
            if (job.dir) await rm(job.dir, { recursive: true, force: true }).catch(() => {});
            throw error;
        }
        void run(job, auth.authorization);
        json(res, summary(job), 202);
        return true;
    };
}

module.exports = { transfers };
