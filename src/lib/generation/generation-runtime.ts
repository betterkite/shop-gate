import { DataAgentGenerationRuntimeRegistry } from "@/lib/data-agent";
import { RETAIL_GENERATION_HANDLER } from "@/lib/commerce/retail-generation-executor";

class ApplicationGenerationRuntime extends DataAgentGenerationRuntimeRegistry {
  override async execute(job: import("@/lib/data-agent").DataAgentGenerationJobInput): Promise<void> {
    const envelope = job.executionEnvelope;
    if (envelope && typeof envelope === "object" && "kind" in envelope && envelope.kind === "shopgate.studio-build") {
      const { executeStudioBuild } = await import("@/lib/workbench/studio/build-runner");
      return executeStudioBuild(job);
    }
    return super.execute(job);
  }
}

export function createApplicationGenerationRuntime(): DataAgentGenerationRuntimeRegistry {
  return new ApplicationGenerationRuntime().register(
    RETAIL_GENERATION_HANDLER,
  );
}
