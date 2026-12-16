import {computationOwner} from './operation-names.ts';
import {toolOwner} from './native.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { compile } from '@omniweaver/runtime';
import {
  taskDefinitionSchema,
  taskContract,
  orderedNodes,
} from '../tasks/contracts.ts';
import { validateService, servicePackage } from '../tasks/services.ts';
import { taskPlatformTools, validateTaskToolInputs } from '../tasks/grants.ts';
import { compileJsonSchema } from '../tasks/json-schema.ts';

export async function checkStarters(starters: {code:string}[] = [],signal?: AbortSignal) {
  for (const starter of starters) await compile(starter.code, taskContract, {signal});
}

// Portable starters must not arrive bound to a publisher's private resources.
// Instance-specific checks still run in the ordinary package preview.
export async function checkWorkflowTemplate(
  payload: unknown,
  signal?: AbortSignal,
) {
  try {
    const d = taskDefinitionSchema.parse(
      servicePackage.parse(payload).definition,
    );
    validateService(d);
    validateTaskToolInputs(d);
    orderedNodes(d);
    if (
      !d.service?.version ||
      d.enabled ||
      d.resourceBindings ||
      d.onCollection?.sourceIds.length ||
      d.onCollection?.prioritySourceIds?.length ||
      d.onSourceFailure?.sourceIds.length ||
      d.dataFlow?.datasetInputs?.length ||
      d.appSettings?.some((field) => field.value !== undefined)
    )
      throw Error();
    if (d.inputSchema !== undefined) compileJsonSchema(d.inputSchema);
    for (const node of d.nodes) {
      if (
        node.mcp.length ||
        node.httpAuthConnectionIds?.length ||
        node.browserSourceIds?.length ||
        node.modelCall?.modelProfileId ||
        node.modelCall?.imageAssetIds?.length ||
        node.modelCall?.skills?.length ||
        node.tools.some((name) => !taskPlatformTools.includes(name) &&
          !(name.includes('__') && (toolOwner(name)||computationOwner(name)))) ||
        (node.code !== undefined) === Boolean(node.modelCall)
      )
        throw Error();
      if (node.inputSchema !== undefined) compileJsonSchema(node.inputSchema);
      if (node.outputSchema !== undefined) compileJsonSchema(node.outputSchema);
      if (node.code !== undefined)
        await compile(node.code, taskContract, { signal });
    }
  } catch {
    signal?.throwIfAborted();
    throw new CollectionError(
      'APPLICATION_INCOMPATIBLE',
      '工作流模板未通过校验，请核对代码、授权和本机资源绑定。',
    );
  }
}
