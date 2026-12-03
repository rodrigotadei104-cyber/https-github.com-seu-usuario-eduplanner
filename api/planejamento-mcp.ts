import { planningConfig, planningStore } from '../server/planning/runtime.js';
import { mcpHandler } from '../server/planning/mcp.js';
export default mcpHandler(planningConfig, planningStore);
