// Keep runtime configuration while replacing the complete conversation fixture graph.
export const fixtureState=(snapshot,agents)=>({...snapshot,agents,archived:[],reviews:{},focusAgentId:null,tasks:[],taskNotes:[],taskPriorities:{},reviewPriorities:{},inbox:[],inboxWaiting:0,inboxClearThrough:0,quoteThreads:[],messages:{},paneLinks:{},tags:{},boards:[]});
export const fixtureIntakeStatus={policies:[],connectors:[]};
// Default API contract for tests whose subject is independent of detail settings.
export const fixturePresentation={state:{revision:0,values:{navigation:'all',timestamps:true,toolCalls:'rows',currentCallPreview:false,toolOutput:'collapsed',activeAgents:false},personalDefault:null,initialized:false,profile:'default',matchesPersonalDefault:false},fields:[],profiles:{}};
