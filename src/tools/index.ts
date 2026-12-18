import { ToolRegistry } from './registry';
import { calculatorTool } from './calculator';
import { currentTimeTool } from './time';
import { webSearchTool } from './websearch';
import { saveMemoryTool } from './memory';

export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry().register(calculatorTool).register(currentTimeTool).register(webSearchTool).register(saveMemoryTool);
}

/** Process-wide registry. Plugins may register additional tools at module load. */
export const toolRegistry = createDefaultRegistry();

export { ToolRegistry };
export type { Tool, ToolContext } from './types';
