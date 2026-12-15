import {createProducer} from './dashboard-producer.mjs';
const tables={jobs:['account_id','status','amount','duedate'],clients:['account_id'],
 users:['account_id'],notifications:['account_id','isread']};
const ddl=`CREATE TABLE IF NOT EXISTS dashboard_change_outbox(account_ref TEXT PRIMARY KEY,event_id TEXT NOT NULL,changed_ms BIGINT NOT NULL);
CREATE OR REPLACE FUNCTION dashboard_queue_account(ref TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF ref IS NOT NULL AND ref<>'' THEN
 INSERT INTO dashboard_change_outbox(account_ref,event_id,changed_ms)
 VALUES(ref,gen_random_uuid()::text,(extract(epoch from clock_timestamp())*1000)::bigint)
 ON CONFLICT(account_ref) DO UPDATE SET event_id=excluded.event_id,changed_ms=excluded.changed_ms;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION dashboard_queue_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN PERFORM dashboard_queue_account(OLD.account_id::text);
 ELSIF TG_OP='INSERT' THEN PERFORM dashboard_queue_account(NEW.account_id::text);
 ELSE
 PERFORM dashboard_queue_account(OLD.account_id::text);
 IF NEW.account_id IS DISTINCT FROM OLD.account_id THEN PERFORM dashboard_queue_account(NEW.account_id::text); END IF;
 END IF;
 RETURN NULL;
END $$;`;
export async function installTiquetOutbox(db){
 await db.transaction(async tx=>{
  await tx.exec(ddl);
  for(const [table,columns] of Object.entries(tables)){
   await tx.exec(`DROP TRIGGER IF EXISTS dashboard_${table}_insdel ON ${table};
    CREATE TRIGGER dashboard_${table}_insdel AFTER INSERT OR DELETE ON ${table}
    FOR EACH ROW EXECUTE FUNCTION dashboard_queue_trigger();
    DROP TRIGGER IF EXISTS dashboard_${table}_upd ON ${table};
    CREATE TRIGGER dashboard_${table}_upd AFTER UPDATE OF ${columns.join(',')} ON ${table}
    FOR EACH ROW WHEN (${columns.map(c=>'OLD.'+c+' IS DISTINCT FROM NEW.'+c).join(' OR ')})
    EXECUTE FUNCTION dashboard_queue_trigger();`);
  }
 })();
 return {pending(limit){return db.prepare(`SELECT o.account_ref,o.event_id,o.changed_ms,a.hub_organization_id AS organization_ref
 FROM dashboard_change_outbox o JOIN accounts a ON a.id::text=o.account_ref
 WHERE a.hub_organization_id IS NOT NULL AND a.hub_organization_id<>'' ORDER BY o.changed_ms LIMIT ?`).all(limit);},
 ack(account,id){return db.prepare('DELETE FROM dashboard_change_outbox WHERE account_ref=? AND event_id=?').run(account,id);}};
}
export async function startTiquetDashboard(db,env=process.env){
 if(env.V79_DASHBOARD_EVENTS_ENABLED!=='1')return;
 const store=await installTiquetOutbox(db);
 const producer=createProducer({product:'tiquet',store,endpoint:env.V79_DASHBOARD_EVENT_URL,
 secret:env.V79_DASHBOARD_EVENT_TIQUET_SECRET,report:(...a)=>console.warn('[dashboard]',...a)});
 producer.start();return producer;
}
