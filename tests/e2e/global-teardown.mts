import pg from "pg";
/** CI PostgreSQL is disposable; restore the only global setting and let service teardown discard fixture rows. */
export default async function teardown(){const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();try{await db.query("update public.system_settings set value='off' where key='self_service_school_registration'");}finally{await db.end();}}
