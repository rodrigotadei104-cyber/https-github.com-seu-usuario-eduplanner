import { planningConfig, planningStore } from '../server/planning/runtime';
import { mcpHandler } from '../server/planning/mcp';
export default mcpHandler(planningConfig, planningStore);
