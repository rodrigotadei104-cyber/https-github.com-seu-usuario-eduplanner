import postgres from 'postgres';
import { availabilityHandler } from '../server/alfred-availability.mjs';
import { queryArgs, readAvailability } from '../server/alfred-agenda-query.mjs';

const connection = process.env.ALFRED_EDUPLANNER_DB_URL;
const token = process.env.ALFRED_EDUPLANNER_TOKEN;
const account = 'eduplanner_alfred_login';
let db;
function storeForConfiguredAccount() {
    if (!connection) return null;
    try {
        const location = new URL(connection);
        if (!['postgres:', 'postgresql:'].includes(location.protocol)
            || !new RegExp('^'+account+'(?:\\.[a-z0-9]+)?$').test(decodeURIComponent(location.username))
            || !location.password || location.search || location.hash) return null;
    } catch {return null;}
    return async input => {
        db ??= postgres(connection,{ssl:{rejectUnauthorized:true},max:1,connect_timeout:4,idle_timeout:10,prepare:false});
        return db.begin('read only',async tx=>{
            await tx`set local statement_timeout = '4000ms'`;
            const [identity]=await tx`
                select current_user::text as name, r.rolsuper or r.rolbypassrls as privileged,
                       pg_has_role(current_user, 'eduplanner_alfred_read', 'USAGE') as allowed,
                       not exists (
                           select from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
                           where n.nspname='public' and (p.prosecdef or p.provolatile='v')
                             and has_function_privilege(current_user,p.oid,'EXECUTE')
                       ) as routine_isolation
                from pg_catalog.pg_roles r where r.rolname=current_user
            `;
            if(identity?.name!==account || identity?.privileged!==false || identity?.allowed!==true || identity?.routine_isolation!==true) throw new Error('Identidade indevida');
            const [result]=await tx.unsafe(readAvailability,queryArgs(input));
            return result;
        });
    };
}
export default availabilityHandler({store:storeForConfiguredAccount(),token});
