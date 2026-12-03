import postgres from 'postgres';
import { availabilityHandler, alfredAccount, identityGuard } from '../server/alfred-availability.mjs';
import { queryArgs, readAvailability } from '../server/alfred-agenda-query.mjs';

const connection = process.env.ALFRED_EDUPLANNER_DB_URL;
const token = process.env.ALFRED_EDUPLANNER_TOKEN;
let db, guard;
function storeForConfiguredAccount() {
    if (!connection) return null;
    try {
        const location = new URL(connection);
        if (!['postgres:', 'postgresql:'].includes(location.protocol)
            || !new RegExp('^'+alfredAccount+'(?:\\.[a-z0-9]+)?$').test(decodeURIComponent(location.username))
            || !location.password || location.search || location.hash) return null;
        // The transaction pooler (6543) cannot hold prepared statements; direct/session connections can,
        // which amortizes the planning cost of the availability query across requests.
        const prepare = location.port !== '6543';
        return async input => {
            if (!db) {
                db = postgres(connection, { ssl: { rejectUnauthorized: true }, max: 2, connect_timeout: 4, idle_timeout: 60, prepare });
                guard = identityGuard();
            }
            return db.begin('read only', async tx => {
                await tx`set local statement_timeout = '4000ms'`;
                await guard(tx);
                const [result] = await tx.unsafe(readAvailability, queryArgs(input));
                return result;
            });
        };
    } catch {return null;}
}
export default availabilityHandler({store:storeForConfiguredAccount(),token});
