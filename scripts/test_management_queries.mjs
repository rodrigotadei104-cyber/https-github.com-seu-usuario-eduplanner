import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Local unit tests only: pure report helpers, no database or production access.
const output = await build({ entryPoints: ['utils/managementReports.ts'], bundle: true, write: false, platform: 'node', format: 'esm' });
const { resolvePeriod, monthPeriod, weekStartKey, weeksInPeriod, groupFeriasPeriods, roomFreeIntervals, roundHours, occupancyPercent } =
    await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`);
const today = '2026-12-03'; // Thursday

// resolvePeriod
assert.deepEqual(resolvePeriod({}, today, { maxDays: 180, defaultDays: 7 }), { de: today, ate: '2026-12-09' });
assert.deepEqual(resolvePeriod({ de: '2026-12-10', ate: '2026-12-20' }, today, { maxDays: 180, defaultDays: 7 }), { de: '2026-12-10', ate: '2026-12-20' });
assert.deepEqual(resolvePeriod({ de: '2026-12-10' }, today, { maxDays: 180, defaultDays: 7 }), { de: '2026-12-10', ate: '2026-12-16' });
assert.throws(() => resolvePeriod({ de: '2026-13-01' }, today, { maxDays: 180, defaultDays: 7 }), /Informe um período válido/);
assert.throws(() => resolvePeriod({ de: '2026-12-10', ate: '2026-12-09' }, today, { maxDays: 180, defaultDays: 7 }), /Informe um período válido/);
assert.throws(() => resolvePeriod({ de: today, ate: '2027-06-01' }, today, { maxDays: 180, defaultDays: 7 }), /Consulte até 180 dias/);
assert.deepEqual(resolvePeriod({ de: today, ate: '2027-05-31' }, today, { maxDays: 180, defaultDays: 7 }), { de: today, ate: '2027-05-31' }); // exactly 180 days
assert.throws(() => resolvePeriod({ de: '2026-12-01' }, today, { maxDays: 180, defaultDays: 7, futureOnly: true }), /Consulte um período futuro/);
assert.deepEqual(resolvePeriod({ de: today }, today, { maxDays: 92, defaultDays: 28, futureOnly: true }), { de: today, ate: '2026-12-30' });
assert.throws(() => resolvePeriod({ de: '2025-01-01' }, today, { maxDays: 366, defaultDays: 31, pastDays: 366 }), /Consulte no máximo 366 dias no passado/);
assert.deepEqual(resolvePeriod({ de: '2025-12-03', ate: '2025-12-10' }, today, { maxDays: 366, defaultDays: 31, pastDays: 366 }), { de: '2025-12-03', ate: '2025-12-10' });

// monthPeriod
assert.deepEqual(monthPeriod(today), { de: '2026-12-01', ate: '2026-12-31' });
assert.deepEqual(monthPeriod('2026-02-05'), { de: '2026-02-01', ate: '2026-02-28' });
assert.deepEqual(monthPeriod('2028-02-10'), { de: '2028-02-01', ate: '2028-02-29' });
assert.deepEqual(monthPeriod('2026-01-31'), { de: '2026-01-01', ate: '2026-01-31' });

// weekStartKey (Monday)
assert.equal(weekStartKey('2026-12-03'), '2026-11-30'); // Thursday
assert.equal(weekStartKey('2026-12-06'), '2026-11-30'); // Sunday
assert.equal(weekStartKey('2026-11-30'), '2026-11-30'); // Monday
assert.equal(weekStartKey('2026-12-07'), '2026-12-07'); // next Monday

// weeksInPeriod (clipped to the period)
assert.deepEqual(weeksInPeriod('2026-12-03', '2026-12-16'), [
    { inicio: '2026-12-03', fim: '2026-12-06' },
    { inicio: '2026-12-07', fim: '2026-12-13' },
    { inicio: '2026-12-14', fim: '2026-12-16' }
]);
assert.deepEqual(weeksInPeriod('2026-12-07', '2026-12-07'), [{ inicio: '2026-12-07', fim: '2026-12-07' }]);
assert.deepEqual(weeksInPeriod('2026-12-07', '2026-12-13'), [{ inicio: '2026-12-07', fim: '2026-12-13' }]);

// groupFeriasPeriods: consecutive days per instructor/name, unordered input
const ferias = groupFeriasPeriods([
    { instrutorId: 'b', instrutor: 'Bruna', data: '2027-01-05', nome: 'Férias' },
    { instrutorId: 'a', instrutor: 'Ana', data: '2027-01-04', nome: 'Férias' },
    { instrutorId: 'a', instrutor: 'Ana', data: '2027-01-06', nome: 'Férias' },
    { instrutorId: 'a', instrutor: 'Ana', data: '2027-01-05', nome: 'Férias' },
    { instrutorId: 'a', instrutor: 'Ana', data: '2027-02-01', nome: 'Férias' },
    { instrutorId: 'b', instrutor: 'Bruna', data: '2027-01-06', nome: 'Férias' }
]);
assert.deepEqual(ferias, [
    { instrutorId: 'a', instrutor: 'Ana', nome: 'Férias', de: '2027-01-04', ate: '2027-01-06', dias: 3 },
    { instrutorId: 'a', instrutor: 'Ana', nome: 'Férias', de: '2027-02-01', ate: '2027-02-01', dias: 1 },
    { instrutorId: 'b', instrutor: 'Bruna', nome: 'Férias', de: '2027-01-05', ate: '2027-01-06', dias: 2 }
]);
assert.deepEqual(groupFeriasPeriods([]), []);

// roomFreeIntervals
const windows = [{ dia: 1, inicio: '08:00', fim: '12:00' }];
assert.deepEqual(roomFreeIntervals(windows, [{ inicio: '09:00', fim: '10:00' }], false),
    [{ inicio: '08:00', fim: '09:00' }, { inicio: '10:00', fim: '12:00' }]);
assert.deepEqual(roomFreeIntervals(windows, [{ inicio: '09:00', fim: '10:00' }, { inicio: '09:30', fim: '11:00' }], false),
    [{ inicio: '08:00', fim: '09:00' }, { inicio: '11:00', fim: '12:00' }]);
assert.deepEqual(roomFreeIntervals(windows, [], true), []);
assert.deepEqual(roomFreeIntervals(windows, [{ inicio: '00:00', fim: '23:59' }], false), []);
assert.deepEqual(roomFreeIntervals([{ dia: 1, inicio: '08:00', fim: '23:59' }], [{ inicio: '22:00', fim: '23:59' }], false),
    [{ inicio: '08:00', fim: '22:00' }]); // 23:59 closes the day, no 1-minute sliver
assert.deepEqual(roomFreeIntervals([], [{ inicio: '09:00', fim: '10:00' }], false), []);

// roundHours / occupancyPercent
assert.equal(roundHours(1.23456), 1.235);
assert.equal(roundHours(0), 0);
assert.equal(occupancyPercent(60, 240), 25);
assert.equal(occupancyPercent(240, 240), 100);
assert.equal(occupancyPercent(0, 0), null);
assert.equal(occupancyPercent(120, null), null);

console.log('OK: períodos, mês corrente, semanas, férias consecutivas, intervalos livres de sala, arredondamento e ocupação.');
