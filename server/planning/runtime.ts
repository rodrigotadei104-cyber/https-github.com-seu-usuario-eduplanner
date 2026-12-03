import { configuration } from './security.js';
import { PlanningStore, openPlanningDatabase } from './store.js';
export const planningConfig = configuration(process.env);
export const planningStore = planningConfig ? new PlanningStore(openPlanningDatabase(planningConfig), planningConfig) : null;
