import type { MessageMap } from './types/messages';

type Ticket = { course:string; expires:number; seen:string[] };
type Store = {
  get(key:string):Promise<Record<string,unknown>>;
  set(data:Record<string,unknown>):Promise<unknown>;
  remove(key:string|string[]):Promise<unknown>;
};
export const flowKey=(id:number)=>'course-flow-'+id;

// Only the top study page can save a short-lived, tab-bound handoff.
// While a submission may be in flight, there is no automatic resume ticket.
export function createCourseFlowStore(store:Store) {
  const queues = new Map<number,Promise<unknown>>();
  function handle(id:number, href:string, data:MessageMap['MIXED_FLOW']['req']) {
    const key=flowKey(id);
    const action=async ():Promise<MessageMap['MIXED_FLOW']['res']>=>{
      const url = new URL(href);
      const params = new Map<string, string>();
      for (const [k, v] of url.searchParams) params.set(k.toLowerCase(), v);
      const courseId=params.get('courseid');
      const course=JSON.stringify([url.origin,courseId,params.get('clazzid') ?? params.get('classid') ?? null]);
      if (!courseId || !/\/mycourse\/studentstudy\/?$/i.test(url.pathname) ||
          data.action==='stop' || data.action==='quiz') {
        await store.remove([key]);
        return {};
      }
      if (data.action==='running') {
        const seen=(data.seen ?? []).filter(v=>/^[a-f0-9]{1,8}$/.test(v)).slice(-256);
        await store.set({[key]:{course,expires:Date.now()+120000,seen}});
        return {};
      }
      const ticket=(await store.get(key))[key] as Ticket | undefined;
      if (!ticket) return {};
      await store.remove([key]);
      if (ticket.course!==course || ticket.expires<=Date.now() || !Array.isArray(ticket.seen)) return {};
      return {seen:ticket.seen};
    };
    const pending = (queues.get(id) ?? Promise.resolve()).then(action,action);
    queues.set(id,pending);
    const release=()=>{ if(queues.get(id)===pending) queues.delete(id); };
    void pending.then(release,release);
    return pending;
  }
  return handle;
}
