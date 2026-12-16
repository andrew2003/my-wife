/** Options of the ai service in the dev runner: the canvas sample `/hop` is for the demo only. */
export function aiDemoOptions(env: NodeJS.ProcessEnv): { seedSampleCommands?: true } {
  return env.DEMO_LOGIN === "1" ? { seedSampleCommands: true } : {};
}
