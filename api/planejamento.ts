import { planningConfig, planningStore } from '../server/planning/runtime.js';
import { appHandler } from '../server/planning/http.js';
export default appHandler(planningConfig, planningStore);
