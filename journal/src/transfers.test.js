const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { transfers } = require('./transfers');

test('CSV import sends one create batch and rejects duplicates before calling Java', async () => {
    const calls = [];
    class HttpError extends Error {
        constructor(status, message, record) {
            super(message);
            this.status = status;
            this.record = record;
        }
    }
    const route = transfers({
        java: async (path, authorization, options) => {
            calls.push({ path, authorization, options });
            return Response.json({ saved: JSON.parse(options.body).length });
        },
        broadcast() {},
        json(res, body, status = 200) {
            res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        },
        HttpError,
        relaySecret: 'test-only',
    });
    const server = createServer((req, res) => {
        route(req, res, new URL(req.url, 'http://localhost').pathname, { owner: 1, authorization: 'Bearer test' }).catch(error => {
            res.writeHead(error.status ?? 500).end();
        });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/transfers/imports';
    const header = '\ufeffid,name,group,dormitory,room,moveinDate,country,notes,revision\r\n';
    const first = '1,Анна,P3223,,,,,"Строка ""1""\nСтрока 2",deadbeef-0000-4000-8000-0123456789ab\r\n';
    async function upload(rows, allowEditing = false) {
        const response = await fetch(endpoint + '?allowEditing=' + allowEditing, { method: 'POST', body: header + rows });
        assert.equal(response.status, 202);
        const { id } = await response.json();
        for (let attempt = 0; attempt < 50; attempt++) {
            const job = await (await fetch(endpoint + '/' + id)).json();
            if (['completed', 'failed'].includes(job.state)) return job;
            await delay(20);
        }
        throw new Error('Import did not reach a terminal state');
    }
    try {
        const duplicate = await upload(first + first);
        assert.equal(duplicate.state, 'failed');
        assert.equal(duplicate.succeeded, 0);
        assert.equal(duplicate.errors[0].record, 3);
        assert.equal(calls.length, 0);

        const completed = await upload(first + '2,Иван,P3223,,,,,,\r\n');
        assert.equal(completed.state, 'completed');
        assert.equal(completed.succeeded, 2);
        assert.equal(completed.progress, 100);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].path, '/journal-support/csv?allowEditing=false');
        assert.equal(calls[0].options.headers['X-Journal-Secret'], 'test-only');
        const students = JSON.parse(calls[0].options.body);
        assert.equal(students[0].student.notes, 'Строка "1"\nСтрока 2');
        assert.deepEqual(students.map(row => row.student.id), [1, 2]);
        assert.equal(students[0].revision, null);

        const edited = await upload(first, true);
        assert.equal(edited.state, 'completed');
        assert.equal(edited.allowEditing, true);
        assert.equal(calls[1].path, '/journal-support/csv?allowEditing=true');
        assert.equal(JSON.parse(calls[1].options.body)[0].revision, 'deadbeef-0000-4000-8000-0123456789ab');
    } finally {
        server.close();
    }
});

test('CSV export sends the first page before the next page is ready', async () => {
    let releasePage;
    const secondPage = new Promise(resolve => { releasePage = resolve; });
    const pages = [];
    class HttpError extends Error {
        constructor(status, message) {
            super(message);
            this.status = status;
        }
    }
    const route = transfers({
        async java(path) {
            const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
            pages.push(page);
            if (page === 2) await secondPage;
            return Response.json({ items: [{ id: page, name: 'Студент ' + page }], totalPages: 2, totalItems: 2 });
        },
        HttpError,
    });
    const server = createServer((req, res) => {
        route(req, res, new URL(req.url, 'http://localhost').pathname, { owner: 1, authorization: 'Bearer test' }).catch(error => {
            if (!res.headersSent) res.writeHead(error.status ?? 500).end();
        });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/transfers/exports';
    try {
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('x-csv-total-rows'), '2');
        assert.equal(response.headers.get('content-disposition'), 'attachment; filename="students.csv"');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let first = '';
        while (!first.includes('1,Студент 1')) {
            const chunk = await reader.read();
            assert.ok(!chunk.done);
            first += decoder.decode(chunk.value, { stream: true });
        }
        assert.match(first, /id,name.*\n1,Студент 1/);
        const duplicate = await fetch(endpoint);
        assert.equal(duplicate.status, 429);
        releasePage();
        let remaining = '';
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            remaining += Buffer.from(chunk.value).toString();
        }
        assert.match(remaining, /2,Студент 2/);
        assert.deepEqual(pages, [1, 2]);
    } finally {
        releasePage();
        server.close();
    }
});
