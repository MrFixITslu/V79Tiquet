// Employee compensation only. Internal project costing uses its own dated history.
export function validEmployeeHourlyRate(value){
 return typeof value==="number"&&Number.isFinite(value)&&value>0&&value<=99999999.99&&
 Math.abs(value*100-Math.round(value*100))<0.00001;
}

// Null/omitted rate patches retain the existing field under this API.
export function validEmployeeHourlyRatePatch(value){
 return value===undefined||value===null||validEmployeeHourlyRate(value);
}
