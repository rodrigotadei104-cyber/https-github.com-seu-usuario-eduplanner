import { configuration } from './security';
import { PlanningStore, openPlanningDatabase } from './store';
export const planningConfig = configuration(process.env);
export const planningStore = planningConfig ? new PlanningStore(openPlanningDatabase(planningConfig), planningConfig) : null;
