import { createHash } from 'node:crypto';

const fields = ['eventId','organizationId','destination','name','nameRevision'];
const validId = (value, max) => typeof value === 'string' && value.length >= 1 &&
  value.length <= max && /^[A-Za-z0-9._:@-]+$/.test(value);
export function validateOrganizationNameSync(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value,key)) ||
      !validId(value.eventId,180) || !validId(value.organizationId,100) ||
      value.destination !== 'tiquet' || typeof value.name !== 'string' ||
      value.name.length < 1 || value.name.length > 120 || value.name.trim() !== value.name ||
      /[\x00-\x1f\x7f]/.test(value.name) || !Number.isSafeInteger(value.nameRevision) ||
      value.nameRevision < 1) return null;
  return Object.fromEntries(fields.map(k=>[k,value[k]]));
}
export class OrganizationNameConflict extends Error {
  constructor(message) { super(message); this.name='OrganizationNameConflict'; }
}

// Only called by the signed Hub delivery endpoint. Lock the linked active account,
// and commit the receipt, revision and display-name change in the same transaction.
export async function applyOrganizationNameSync(db, body) {
  const input=validateOrganizationNameSync(body);
  if (!input) throw new TypeError('Invalid organisation name event');
  const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const tx=db.transaction(async t=>{
    const account=await t.prepare('SELECT id, status FROM accounts WHERE hub_organization_id = ? FOR UPDATE').get(input.organizationId);
    if (!account || account.status !== 'active') throw new OrganizationNameConflict('Linked workspace unavailable');
    const receipt=await t.prepare('SELECT account_id, payload_hash FROM hub_org_name_receipts WHERE event_id = ?').get(input.eventId);
    if (receipt) {
      if (receipt.account_id !== account.id || receipt.payload_hash !== hash) throw new OrganizationNameConflict('Conflicting event ID');
      return {duplicate:true};
    }
    const previous=await t.prepare('SELECT name_revision FROM hub_org_name_state WHERE account_id = ?').get(account.id);
    if (previous && Number(previous.name_revision)===input.nameRevision) throw new OrganizationNameConflict('Conflicting name revision');
    const obsolete=Boolean(previous && Number(previous.name_revision)>input.nameRevision);
    if (!obsolete) {
      const updated=await t.prepare('UPDATE accounts SET name = ? WHERE id = ? AND hub_organization_id = ? AND status = ?')
        .run(input.name,account.id,input.organizationId,'active');
      if (updated.changes!==1) throw new OrganizationNameConflict('Workspace changed during rename');
      await t.prepare('INSERT INTO hub_org_name_state (account_id, name_revision, name) VALUES (?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET name_revision=EXCLUDED.name_revision, name=EXCLUDED.name')
        .run(account.id,input.nameRevision,input.name);
    }
    await t.prepare('INSERT INTO hub_org_name_receipts (event_id, account_id, name_revision, payload_hash) VALUES (?, ?, ?, ?)')
      .run(input.eventId,account.id,input.nameRevision,hash);
    return {duplicate:false,obsolete};
  });
  return tx();
}

export function createOrganizationNameSyncHandler(db) {
  return async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    const input=validateOrganizationNameSync(req.body);
    if(!input)return res.status(400).json({error:'Invalid Hub organisation name event'});
    try {
      const result=await applyOrganizationNameSync(db,input);
      return res.json({accepted:true,...input,...result});
    }catch(error){
      if(error instanceof OrganizationNameConflict || error?.code==='23505')
        return res.status(409).json({error:'Organisation name delivery conflict'});
      return res.status(503).json({error:'Organisation name delivery unavailable'});
    }
  };
}
