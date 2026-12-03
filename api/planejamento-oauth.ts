import { planningConfig, planningStore } from '../server/planning/runtime.js';
import { oauthHandler } from '../server/planning/oauth.js';
export default oauthHandler(planningConfig, planningStore);
