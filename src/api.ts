// Central API client. All real data now lives on the server — nothing in
// this app is persisted to localStorage anymore except the session token
// itself (sessionStorage, cleared when the tab closes).

const TOKEN_KEY = "tiquet_token";

// In-memory expectation only. These headers never grant authority; the
// server compares them with the actual authenticated account and user.
let generation=0;
let expected:{accountId:string;userId:string}|null=null;
export function getApiScope(){return generation;}
export function bindApiScope(accountId:string,userId:string){
 if(!accountId||!userId)throw Error("Verified workspace identity required");
 generation++;expected={accountId,userId};
}
function invalidateApiScope(){
 generation++;expected=null;
 window.dispatchEvent(new Event("tiquet:session-invalidated"));
}


export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  generation++;expected=null;
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken(), captured=generation, scope=expected;
  const headers: Record<string, string> = {
    ...(options.body && !(options.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers as Record<string, string> | undefined),
    ...(scope?{"X-V79-Expected-Account":scope.accountId,"X-V79-Expected-User":scope.userId}:{}),
  };

  const res = await fetch(`/api${path}`, { ...options, headers, credentials: "same-origin" });

  if(captured!==generation)throw new ApiError(409,"Workspace changed; response discarded.");
  const isJson = res.headers.get("content-type")?.includes("application/json");
  const data = isJson ? await res.json() : null;
  if(captured!==generation)throw new ApiError(409,"Workspace changed; response discarded.");
  if(res.status===401||data?.code==="WORKSPACE_CHANGED"||data?.code==="HUB_ENTITLEMENT_REVOKED"||data?.code==="ACCOUNT_NOT_ACTIVE"||res.status===402){
    sessionStorage.removeItem(TOKEN_KEY);invalidateApiScope();
    throw new ApiError(res.status,"Session or workspace changed. Please sign in again.");
  }

  if (!res.ok) {
    throw new ApiError(res.status, (data && data.error) || res.statusText);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path, { method: "GET" }),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body instanceof FormData ? body : JSON.stringify(body ?? {}) }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PUT", body: JSON.stringify(body ?? {}) }),
  del: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};
