import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Local unit tests only: these fixtures do not validate the live production agenda.
const output = await build({ entryPoints: ['utils/multiInstructorCoursePlanning.ts'], bundle: true,
    write: false, platform: 'node', format: 'esm' });
const { suggestMultiInstructorCourseSchedule: suggest, validateMultiInstructorCourseSessions: validate } =
    await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`);
const course = { id: 'course', tenantId: 'tenant', nomeCurso: '40h', cargaTotalHoras: 40, tipoHoraMin: '60', ativo: true };
const subject = (id, hours, order) => ({ id, cursoId: course.id, tenantId: course.tenantId,
    nomeDisciplina: id, cargaHoras: hours, ordem: order });
const instructor = (id, days = [1, 2, 3, 4, 5]) => ({ id, tenantId: 'tenant',
    windows: days.map(dia => ({ dia, inicio: '13:00', fim: '17:00' })), pauses: [], bookings: [], blocks: [] });
const base = { course, subjects: [subject('a', 20, 1), subject('b', 20, 2)],
    from: '2027-01-11', to: '2027-02-26', now: new Date(2026, 11, 3, 12),
    instructors: [instructor('one', [1, 4]), instructor('two', [2, 5]), instructor('three', [3])],
    permittedInstructorsBySubject: { a: ['one', 'two', 'three'], b: ['one', 'two', 'three'] }, roomBookings: [] };
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

function accountIndependently(input, proposal) {
    const occupied = new Set(), bySubject = new Map(), byInstructor = new Map();
    for (const row of proposal.sessions) {
        assert.ok(input.permittedInstructorsBySubject[row.disciplinaId].includes(row.instrutorId));
        const person = input.instructors.find(i => i.id === row.instrutorId);
        const weekday = new Date(`${row.data}T12:00:00`).getDay();
        assert.ok(person.windows.some(w => w.dia === weekday && w.inicio <= row.inicio && w.fim >= row.fim));
        for (const booking of [...person.bookings, ...input.roomBookings]) {
            if (booking.data !== row.data) continue;
            assert.equal(booking.diaInteiro === true, false);
            assert.equal(row.inicio < booking.fim && row.fim > booking.inicio, false);
        }
        for (let minute = minutes(row.inicio); minute < minutes(row.fim); minute++) {
            const key = `${row.data}:${minute}`;
            assert.equal(occupied.has(key), false, 'A cohort cannot have simultaneous lessons'); occupied.add(key);
            bySubject.set(row.disciplinaId, (bySubject.get(row.disciplinaId) || 0) + 1);
            byInstructor.set(row.instrutorId, (byInstructor.get(row.instrutorId) || 0) + 1);
        }
    }
    assert.equal(occupied.size, proposal.allocatedMinutes);
    assert.equal(proposal.requiredMinutes - occupied.size, proposal.missingMinutes);
    for (const row of proposal.instructorMinutes) assert.equal(row.minutes, byInstructor.get(row.instrutorId) || 0);
    if (!proposal.missingMinutes) for (const s of input.subjects)
        assert.equal(bySubject.get(s.id), s.cargaHoras * Number(input.course.tipoHoraMin));
}

let result = suggest(base);
assert.equal(result.requiredMinutes, 2400); assert.equal(result.missingMinutes, 0);
assert.ok(result.instructorMinutes.every(i => i.minutes > 0));
assert.deepEqual(validate(base, result.sessions), []); accountIndependently(base, result);
assert.deepEqual(suggest(base), result, 'Same inputs must yield the same proposal');
assert.deepEqual(suggest({ ...base, instructors: [...base.instructors].reverse() }).sessions, result.sessions);

const single = { ...base, instructors: [instructor('one')], permittedInstructorsBySubject: { a: ['one'], b: ['one'] } };
assert.equal(suggest(single).missingMinutes, 0);
assert.ok(suggest(single).sessions.every(s => s.instrutorId === 'one'));

const restricted = { ...base, permittedInstructorsBySubject: { a: ['one'], b: ['two'] } };
result = suggest(restricted); accountIndependently(restricted, result);
assert.equal(result.missingMinutes, 0);
assert.ok(result.sessions.every(s => s.instrutorId === (s.disciplinaId === 'a' ? 'one' : 'two')));
assert.equal(result.instructorMinutes.find(i => i.instrutorId === 'three').minutes, 0);

for (const hourLength of ['50', '60']) for (const count of [1, 2, 3, 5, 12]) for (const hours of [1, 7, 40, 53]) {
    const people = Array.from({ length: count }, (_, n) => instructor(`person-${n}`));
    const input = { ...base, course: { ...course, cargaTotalHoras: hours, tipoHoraMin: hourLength },
        subjects: [subject('a', hours / 2, 1), subject('b', hours / 2, 2)], instructors: people,
        permittedInstructorsBySubject: { a: people.map(i => i.id), b: people.map(i => i.id) } };
    result = suggest(input); assert.equal(result.missingMinutes, 0);
    assert.equal(result.requiredMinutes, hours * Number(hourLength));
    assert.deepEqual(validate(input, result.sessions), []); accountIndependently(input, result);
}

const blocked = { ...single, instructors: [{ ...single.instructors[0], bookings: [
    { id: 'legacy', data: base.from, inicio: '13:00', fim: '13:01' },
    { id: 'vacation', data: '2027-01-12', inicio: '', fim: '', diaInteiro: true }],
    blocks: [{ data: '2027-01-13', descricao: 'Feriado' }] }], excludedDates: ['2027-01-14'] };
result = suggest(blocked); assert.equal(result.sessions[0].data, '2027-01-15'); accountIndependently(blocked, result);
const room = { ...single, roomBookings: [{ id: 'room', data: base.from, inicio: '16:59', fim: '17:00' }] };
assert.equal(suggest(room).sessions[0].data, '2027-01-12');
const invalidRoomTime = { ...single, roomBookings: [{ id: 'room', data: base.from, inicio: '', fim: '' }] };
assert.equal(suggest(invalidRoomTime).sessions[0].data, '2027-01-12');
const paused = { ...single, instructors: [{ ...single.instructors[0], pauses: [{ dia: 1, inicio: '13:00', fim: '14:00' }] }] };
assert.equal(suggest(paused).sessions[0].inicio, '14:00');
assert.equal(suggest({ ...single, now: new Date(2027, 0, 11, 14) }).sessions[0].data, '2027-01-12');

const impossible = { ...restricted, to: base.from };
result = suggest(impossible); assert.equal(result.allocatedMinutes, 240); assert.equal(result.missingMinutes, 2160);
assert.ok(result.sessions.every(s => s.disciplinaId === 'a'));
assert.match(validate(impossible, result.sessions).join(), /carga/);
const noFirstSubjectCapacity = { ...base, instructors: [instructor('one', []), instructor('two')],
    permittedInstructorsBySubject: { a: ['one'], b: ['two'] } };
assert.deepEqual(suggest(noFirstSubjectCapacity).sessions, []);

const malformed = [
    { instructors: [] }, { instructors: [instructor('same'), instructor('same')] },
    { instructors: [{ ...instructor('one'), tenantId: 'foreign' }] },
    { permittedInstructorsBySubject: {} }, { permittedInstructorsBySubject: { a: ['one'], b: [] } },
    { permittedInstructorsBySubject: { a: ['one', 'one'], b: ['two'] } },
    { permittedInstructorsBySubject: { a: ['foreign'], b: ['two'] } },
    { permittedInstructorsBySubject: { ...base.permittedInstructorsBySubject, foreign: ['one'] } },
    { instructors: [{ ...instructor('one'), bookings: undefined }] }, { roomBookings: undefined },
    { roomBookings: [{ data: 'invalid' }] }, { excludedDates: ['2027-02-30'] },
    { course: { ...course, ativo: false } }, { now: new Date('invalid') }, { to: '2028-01-11' }
];
for (const change of malformed) assert.throws(() => suggest({ ...base, ...change }));

const valid = suggest(base).sessions;
assert.match(validate(base, []).join(), /1 a 500/);
assert.match(validate(base, Array(501).fill(valid[0])).join(), /1 a 500/);
const newlyBusy = { ...base, instructors: base.instructors.map(i => i.id !== valid[0].instrutorId ? i : {
    ...i, bookings: [{ id: 'new-appointment', data: valid[0].data, inicio: valid[0].inicio, fim: valid[0].fim }] }) };
assert.match(validate(newlyBusy, valid).join(), /fora dos turnos/);
assert.match(validate(base, [valid[0], { ...valid[0], instrutorId: 'two' }, ...valid.slice(1)]).join(), /sobrepostas/);
assert.match(validate(restricted, suggest(base).sessions).join(), /não permitido/);
assert.match(validate(base, [{ ...valid[0], instrutorId: 'foreign' }, ...valid.slice(1)]).join(), /não permitido/);
assert.match(validate(base, [{ ...valid[0], inicio: '12:00' }, ...valid.slice(1)]).join(), /fora/);
assert.match(validate(base, [{ ...valid[0], inicio: '13:00:01' }, ...valid.slice(1)]).join(), /inválido/);
assert.match(validate(base, [{ ...valid[0], disciplinaId: 'foreign' }, ...valid.slice(1)]).join(), /pertence/);
assert.match(validate(base, [{ ...valid[0], data: '2027-02-30' }, ...valid.slice(1)]).join(), /inválido/);
assert.match(validate(base, [null, ...valid.slice(1)]).join(), /inválido/);
const swapped = valid.map((s, n) => n === 0 ? { ...s, disciplinaId: 'b' } : n === 5 ? { ...s, disciplinaId: 'a' } : s);
assert.match(validate(base, swapped).join(), /sequência/);
assert.deepEqual(base.instructors[0].bookings, [], 'Calculation must not mutate input agendas');
console.log('OK: cálculo local com 1, 2, 3, 5 e 12 instrutores; permissões explícitas por disciplina; 80 combinações de carga/hora; turma sem sobreposição; sala, férias, pausas, feriados, dados incompletos e carga insuficiente.');
