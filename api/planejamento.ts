import { planningConfig, planningStore } from '../server/planning/runtime';
import { appHandler } from '../server/planning/http';
export default appHandler(planningConfig, planningStore);
