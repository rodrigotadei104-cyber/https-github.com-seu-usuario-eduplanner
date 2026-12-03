import { planningConfig, planningStore } from '../server/planning/runtime';
import { oauthHandler } from '../server/planning/oauth';
export default oauthHandler(planningConfig, planningStore);
