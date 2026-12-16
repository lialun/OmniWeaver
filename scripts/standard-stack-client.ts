import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
if (
  process.env.OMNI_EXECUTION_MODE !== 'standard' ||
  process.env.OMNI_SMOKE !== 'isolated'
)
  throw Error('NOT_FIXTURE_INSTANCE');
async function api(path: string, method = 'GET', body?: unknown) {
  const response = await fetch('http://web/api' + path, {
    method,
    headers: {
      'x-omniweaver-ui': '1',
      origin: 'http://web',
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw Error('HTTP_' + response.status);
  return response.json();
}
async function verifyInstallation(restart: boolean) {
  const { Client, StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'installation-check', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3000/mcp'), {
      requestInit: {
        headers: { authorization: 'Bearer ' + process.env.API_TOKEN },
      },
    }),
  );
  try {
    let catalog = await api('/applications');
    const empty = process.env.APPLICATION_PRESET === 'empty' && !restart;
    assert.equal(catalog.items.length, 10);
    const names = async () =>
      (await client.listTools()).tools.map((t) => t.name);
    if(process.env.APPLICATION_PRESET==='empty' && process.env.OMNI_FUNCTIONS_ONLY==='yes'){
      const target={name:'order-margin'};
      const name='app__order_margin__calculate';
      if(!restart){
        assert.ok(!(await names()).includes(name));
        const plan=await api('/marketplace/preview','POST',target);
        assert.deepEqual(plan.actions[0].tools,[name]);
        const install=await client.callTool({name:'marketplace_install',arguments:{target,review:plan.review}});
        assert.ok(!install.isError,'STANDALONE_TOOL_INSTALL');
        catalog = await api('/applications');
      }
      assert.ok((await names()).includes(name));
      const invoked=await client.callTool({name,arguments:{revenue:0,cost:250}});
      assert.deepEqual(invoked.structuredContent,{result:-250});
      console.log('Standalone application computation verified '+(restart?'after restart':'before native app installation'));
    }
    if (empty) {
      assert.ok(
        catalog.items.every((a: { state: string }) => a.state === 'absent'),
      );
      assert.ok(!(await names()).includes('sources_list'));
      assert.ok(!(await names()).includes('auth_sites_list'));
      await assert.rejects(api('/auth/sites'),/HTTP_404/);
      assert.ok(!(await names()).includes('tasks_save'));
      assert.equal((await api('/tasks')).items.length, 0);
      const payload = JSON.parse(
        await readFile(
          new URL('./estimate.application.json', import.meta.url),
          'utf8',
        ),
      );
      const inspection = await api('/services/package/preview', 'POST', {
        package: payload,
      });
      const install = await client.callTool({
        name: 'services_package_install',
        arguments: { package: payload, review: inspection.review },
      });
      assert.ok(!install.isError, 'PACKAGE_FIXTURE_INSTALL');
      const published = install.structuredContent as {
        release: string;
        name: string;
        taskId: string;
      };
      assert.ok(!(await names()).includes(published.name));
      await api('/services', 'POST', {
        name: published.name,
        release: published.release,
        action: 'resume',
      });
      const { workspace } = await api('/applications');
      assert.equal(workspace[0].name, published.name);
      const receipt = await api('/services/' + published.name, 'POST', {
        release: workspace[0].release,
        requestId: randomUUID(),
        input: { units: 4 },
        waitMs: 10000,
      });
      assert.equal(receipt.output.total, 12);
      // Review in Web, apply through compact MCP, verify the effective result in Web.
      payload.definition.service.version = '1.1.0';
      payload.definition.service.description = '每件 4 元。';
      payload.definition.nodes[0].code =
        payload.definition.nodes[0].code.replace('* 3', '* 4');
      const upgrade = await api('/services/package/preview', 'POST', {
        package: payload,
      });
      assert.equal(upgrade.update.customized, false);
      const compact = new Client({ name: 'compact-upgrade', version: '1' });
      await compact.connect(
        new StreamableHTTPClientTransport(
          new URL('http://127.0.0.1:3000/mcp/compact'),
          {
            requestInit: {
              headers: { authorization: 'Bearer ' + process.env.API_TOKEN },
            },
          },
        ),
      );
      try {
        const apply = () =>
          compact.callTool({
            name: 'platform_tool_call',
            arguments: {
              name: 'services_package_install',
              input: {
                package: payload,
                review: upgrade.review,
                expectedRelease: workspace[0].release,
              },
            },
          });
        assert.ok(!(await apply()).isError, 'COMPACT_UPGRADE_FAILED');
        assert.ok((await apply()).isError, 'COMPACT_STALE_UPGRADE_ALLOWED');
      } finally {
        await compact.close();
      }
      const [updated] = (await api('/applications')).workspace;
      assert.notEqual(updated.release, workspace[0].release);
      assert.equal(
        (await api('/services/' + published.name)).item.taskId,
        published.taskId,
      );
      const after = await api('/services/' + published.name, 'POST', {
        release: updated.release,
        requestId: randomUUID(),
        input: { units: 4 },
        waitMs: 10000,
      });
      assert.equal(after.output.total, 16);
      await api('/services', 'POST', {
        name: published.name,
        release: updated.release,
        action: 'withdraw',
      });
      assert.equal((await api('/applications')).workspace.length, 0);
      const summary = JSON.parse(
        await readFile(
          new URL('./shop-summary.application.json', import.meta.url),
          'utf8',
        ),
      );
      const trial = await api('/services/package/preview', 'POST', {
        package: summary,
      });
      const saved = await api('/services/package/install', 'POST', {
        package: summary,
        review: trial.review,
      });
      await api('/services', 'POST', {
        name: saved.name,
        release: saved.release,
        action: 'resume',
      });
      const { item: report } = await api('/services/' + saved.name);
      assert.equal(
        report.resultPage.html,
        summary.definition.service.resultPage.html,
      );
      const result = await client.callTool({
        name: saved.name,
        arguments: {
          release: report.release,
          requestId: randomUUID(),
          input: { text: '东店，12\n西店，7\n东店，3' },
          waitMs: 10000,
        },
      });
      assert.ok(!result.isError, 'EMPTY_APP_CALL_FAILED');
      assert.equal(
        (result.structuredContent as { output: { total: number } }).output
          .total,
        22,
      );
      assert.equal(
        (result.structuredContent as { output: { shops: { units: number }[] } })
          .output.shops[0].units,
        15,
      );
      const configured = await client.callTool({
        name: 'services_change',
        arguments: {
          name: saved.name,
          release: report.release,
          action: 'configure',
          values: { descending: false },
        },
      });
      assert.ok(!configured.isError, 'EMPTY_APP_SETTINGS_FAILED');
      const { item: changedReport } = await api('/services/' + saved.name);
      assert.ok(changedReport.configurable);
      const reordered = await api('/services/' + saved.name, 'POST', {
        release: changedReport.release,
        requestId: randomUUID(),
        input: { text: '东店，12\n西店，7\n东店，3' },
        waitMs: 10000,
      });
      assert.equal(reordered.output.shops[0].units, 7);
      await api('/services', 'POST', {
        name: saved.name,
        release: changedReport.release,
        action: 'pause',
      });
      for (const [index, id] of [
        'models', 'chat', 'workflows',
        'accounts',
        'collection',
        'topics',
        'report',
        'repair',
        'translation',
        'research',
      ].entries()) {
        const result = await client.callTool({
          name: 'platform_applications_change',
          arguments: {
            id,
            action: 'install',
            revision: catalog.revision + index,
          },
        });
        assert.ok(!result.isError, 'INSTALL_FIXTURE_FAILED');
      }
      assert.ok((await names()).includes('sources_list'));
    } else if (!restart) {
      assert.ok(
        catalog.items.every((a: { state: string }) => a.state === 'enabled'),
      );
    }
    const live = process.env.OMNI_FUNCTIONS_ONLY === 'yes';
    if (live && !restart) {
      const id = 'accounts';
      const accounts = await api('/applications');
      assert.equal((await api('/auth/sites')).items.length,0);
      assert.ok((await names()).includes('auth_sites_list'));
      const disabled = await api('/applications','POST',{id,action:'disable',revision:accounts.revision});
      await assert.rejects(api('/auth/sites'),/HTTP_404/);
      assert.ok(!(await names()).includes('auth_sites_list'));
      const accountRead = await client.callTool({name:'auth_sites_list',arguments:{}}).catch((error:unknown)=>{
        // An HTTP MCP request can be routed to a fresh registry without this tool.
        if (error instanceof Error && /tool.*not found/i.test(error.message)) return {isError:true};
        throw error;
      });
      assert.ok(accountRead.isError,'ACCOUNTS_FIXTURE_NOT_BLOCKED');
      assert.ok((await client.callTool({name:'settings_policy_get',arguments:{id:'accounts-renewal'}})).isError);
      assert.ok((await names()).includes('sources_list'));
      await api('/settings');
      await api('/applications','POST',{id,action:'enable',revision:disabled.revision});
      const renewal = await client.callTool({name:'settings_policy_get',arguments:{id:'accounts-renewal'}});
      assert.ok(!renewal.isError,'ACCOUNT_RULE_UNAVAILABLE');
      const {code,sample} = renewal.structuredContent as {code:string;sample:Record<string,unknown>};
      const decision=await client.callTool({name:'settings_policy_preview',arguments:{
        trial:{id:'accounts-renewal',code,sample:{...sample,remainingSeconds:30}}
      }});
      assert.deepEqual((decision.structuredContent as {decision:unknown}).decision,{action:'refresh',refreshField:'refresh_token'});
      assert.equal((await api('/auth/sites')).items.length,0);
      console.log('Verified external accounts isolation and dynamic renewal');
      const selection = await client.callTool({
        name: 'settings_policy_get', arguments: {id:'research'},
      });
      const rule = selection.structuredContent as {code:string; samples:{candidates:{id:string}[]}[]};
      const mixed = rule.samples[1];
      const dryRun = await client.callTool({
        name: 'settings_policy_preview',
        arguments: {trial: {
          id: 'research', sample: mixed,
          code: rule.code.replace('minimumEvidenceForPolling = 0', 'minimumEvidenceForPolling = 2'),
        }},
      });
      assert.deepEqual((dryRun.structuredContent as {decision: unknown}).decision, [
        mixed.candidates[0].id, {id: mixed.candidates[1].id, holdAfterVerification: true},
      ]);
      console.log('Verified per-source discovery holds through MCP');
      const ref={application:'translation'};
      const trial = await api('/services/package/preview','POST',{package:ref});
      assert.equal(trial.name,'biz_translate_article');
      const template=await client.readResource({uri:'omniweaver://application-workflows/translation/full'});
      assert.equal(JSON.parse((template.contents[0] as {text:string}).text).review,trial.review);
      const prepared=await client.callTool({
        name:'services_package_install',arguments:{package:ref,review:trial.review},
      });
      assert.ok(!prepared.isError,'OFFICIAL_WORKFLOW_INSTALL_FAILED');
      assert.equal((prepared.structuredContent as {paused:boolean}).paused,true);
      const {readBundled} = await import('../apps/server/src/applications/packages.ts');
      const previous = await api('/applications');
      const rename = await client.callTool({
        name:'platform_applications_change',
        arguments:{id:'topics',action:'rename',view:'topic.directory',title:'本机专题',revision:previous.revision},
      });
      assert.ok(!rename.isError,'ENTRY_RENAME_FAILED');
      const arrange = await client.callTool({
        name:'platform_applications_change',
        arguments:{id:'repair',action:'arrange',view:'chat.repairs',sections:['nextStep','summary'],revision:previous.revision+1},
      });
      assert.ok(!arrange.isError,'ENTRY_LAYOUT_FAILED');
      const release = await readBundled('topics');
      release.manifest.viewTitles={'topic.directory':{title:'新版专题',englishTitle:'New topics'}};
      release.manifest.version = '9.8.7';
      release.manifest.operations!.push({
        name:'topics__fixture',title:'Count fixture topics',description:'Count visible topics',group:'topics',
        handler:{kind:'project',key:'topics_list',code:"export default function count(ctx:import('@omniweaver/operation').Input){return (ctx.result as {items:unknown[]}).items.length}"},
      });
      release.manifest.operations!.push({
        name:'topics__team_fixture',title:'Team topic',description:'Save a team topic',group:'topics',
        handler:{kind:'variant',key:'topics_save',code:"export default ({input}:import('@omniweaver/operation').Input)=>({name:'Team '+input.name})"},
      });
      release.modules['topic.md'] += '\nLive release fixture.';
      const directory = '/tmp/ow-smoke-releases';
      await mkdir(directory);
      const path = directory + '/topics.json';
      await writeFile(path, JSON.stringify(release), {flag:'wx'});
      const checked = await api('/applications?check=1');
      assert.equal(checked.items.find((item:{id:string})=>item.id==='topics').availableVersion,'9.8.7');
      const plan = await api('/applications/update?id=topics');
      assert.equal(plan.available,true);
      const applied = await client.callTool({
        name:'platform_applications_upgrade',
        arguments:{id:'topics',review:plan.review,revision:plan.revision,merged:{}},
      });
      assert.ok(!applied.isError,'LIVE_UPGRADE_FAILED');
      await unlink(path);
    }
    if(live){
      assert.ok((await names()).includes('topics__fixture'));
      const count=await client.callTool({name:'topics__fixture',arguments:{}});
      assert.ok(!count.isError,'APPLICATION_OPERATION_FAILED');
      assert.equal((count.structuredContent as {result:number}).result,(await api('/topics')).items.length);
      const localName='topics__local_total';
      const operation={name:localName,title:'Sample total',description:'Calculate a sample total',group:'topics',
        handler:{kind:'compute',workflow:true,input:{count:'integer'},code:"export default ({input}:import('@omniweaver/operation').Input)=>Number(input.count)*3"}};
      const snapshot=await api('/applications/operations?id=topics&name='+localName);
      if(!restart){
        assert.equal(snapshot.current,null);
        const trial=await client.callTool({name:'platform_operations_trial',arguments:{id:'topics',revision:snapshot.revision,operation,input:{count:3}}});
        assert.equal((trial.structuredContent as {result:number}).result,9);
        const body={id:'topics',revision:snapshot.revision,action:'save',operation};
        await api('/applications/operations','POST',body);
        assert.ok((await client.callTool({name:'platform_operations_change',arguments:body})).isError);
      }else assert.equal(snapshot.current.name,localName);
      assert.ok((await names()).includes(localName));
      const total=await client.callTool({name:localName,arguments:{count:8}});
      assert.equal((total.structuredContent as {result:number}).result,24);
      const taskFile='/app/data/runtime/local-operation-consumer';
      let consumer;
      if(!restart){
        const contract=await client.callTool({name:'tasks_contract',arguments:{}});
        assert.ok((contract.structuredContent as {platformTools:string[]}).platformTools.includes(localName));
        consumer=await api('/tasks','POST',{definition:{
          name:'Local operation consumer',
          nodes:[{id:'compute',name:'Test the local grant',tools:[localName],
            code:"import type {TaskContext} from '@omniweaver/task'; export default (ctx:TaskContext)=>ctx.tools.call('topics__local_total',{count:11});"}]
        }});
        await writeFile(taskFile,JSON.stringify({taskId:consumer.taskId,revision:consumer.revision}));
      }else consumer=JSON.parse(await readFile(taskFile,'utf8'));
      const runLocal=()=>api('/tasks/'+consumer.taskId+'/run','POST',{revision:consumer.revision,requestId:randomUUID()});
      const localRun=await runLocal();
      for(let i=0;i<150;i++){
        const {run}=await api('/task-runs/'+localRun.runId);
        if(run.status!=='running'){
          assert.equal(run.status,'succeeded');
          assert.deepEqual(run.steps[0].output,{result:33});
          break;
        }
        if(i===149)throw Error('APPLICATION_TOOL_TIMEOUT');
        await delay(200);
      }
      console.log('Nested application computation verified '+(restart?'after restart':'from a granted workflow'));
      if(restart){
        await api('/applications/operations','POST',{id:'topics',name:localName,revision:snapshot.revision,action:'reset'});
        assert.ok(!(await names()).includes(localName));
        await assert.rejects(runLocal(),/HTTP_4/);
      }
      console.log('Local operations verified '+(restart?'after restart and reset':'through MCP and HTTP'));
      console.log('Dynamic operation verified '+(restart?'after restart':'after hot upgrade'));
      const saved=await api('/services?includePaused=1');
      const starter=saved.items.find((item:{name:string})=>item.name==='biz_translate_article');
      assert.ok(starter?.paused && !starter.automatic,'OFFICIAL_WORKFLOW_NOT_PAUSED');
      assert.ok(!(await names()).includes('biz_translate_article'));
      console.log('Official workflow verified '+(restart?'after restart':'on installation'));
    }
    if (live) {
      const target = {name: 'money-normalizer'};
      const index = await api('/marketplace/search','POST',{query:'元转分'});
      assert.equal(index.total,1);
      assert.equal(index.items[0].name,target.name);
      if (!restart) {
        const plan = await api('/marketplace/preview','POST',target);
        const applied = await client.callTool({name:'marketplace_install',arguments:{target,review:plan.review}});
        assert.ok(!applied.isError,'MARKETPLACE_INSTALL_FIXTURE_FAILED');
        const service = (await api('/services?includePaused=1')).items.find((item:{name:string})=>item.name==='biz_money_normalizer');
        assert.ok(service.paused);
        await api('/services','POST',{action:'resume',name:service.name,release:service.release});
      } else assert.equal(index.items[0].activation,'ready');
      const service=(await api('/services/biz_money_normalizer')).item;
      const output=await client.callTool({name:'biz_money_normalizer',arguments:{
        input:{text:'12.30'},requestId:randomUUID(),release:service.release,waitMs:10000,
      }});
      assert.deepEqual((output.structuredContent as {output:unknown}).output,{fen:1230});
      console.log('Marketplace module verified '+(restart?'after restart':'through HTTP and MCP'));
    }
    const current = await api('/applications');
    if(live){
      const topics=current.items.find((item:{id:string})=>item.id==='topics');
      assert.equal(topics.customTitles['topic.directory'],'本机专题');
      assert.equal(topics.viewTitles['topic.directory'].title,'新版专题');
      const repair=current.items.find((item:{id:string})=>item.id==='repair');
      assert.deepEqual(repair.layouts['chat.repairs'].sections,['nextStep','summary']);
      assert.equal(repair.layouts['source.repair-history'].customized,false);
      console.log('Local entry label and layout verified after '+(restart?'restart':'official update'));
    }
    assert.ok(
      current.items.every(
        (item: { id:string; installedVersion: string; availableVersion: string }) =>
          live && item.id === 'topics'
            ? item.installedVersion === '9.8.7'
            : !!item.installedVersion && item.installedVersion === item.availableVersion,
      ),
    );
    const review = await api('/applications/update?id=repair');
    assert.equal(review.available, false);
    assert.equal(
      review.changes.find((item: { key: string }) => item.key === 'repair')
        .customized,
      restart,
    );
    assert.equal(review.changes.length, 2);
    const prompt = await client.callTool({
      name: 'settings_prompt_read',
      arguments: { id: 'repair' },
    });
    assert.ok(!prompt.isError, 'PROMPT_FIXTURE_FAILED');
    assert.ok(review.prompts[0].original.length > 100);
    assert.equal(
      (prompt.structuredContent as { original: string }).original,
      review.prompts[0].original,
    );
    if(live&&!restart){
      const trial={id:'report-retry',code:"import type {Input} from '@omniweaver/policy';export default (x:Input)=>x.phase==='delivery'?300:120",sample:{phase:'delivery',attempt:1}};
      const preview=await client.callTool({name:'settings_policy_preview',arguments:{trial}});
      assert.ok(!preview.isError,'REPORT_RULE_PREVIEW_FAILED');
      const {hash,decision}=preview.structuredContent as {hash:string;decision:number};
      assert.equal(decision,300);
      const save=await client.callTool({name:'settings_policy_change',arguments:{operation:{action:'save',trial,expectedRevision:null,expectedHash:hash}}});
      assert.ok(!save.isError,'REPORT_RULE_SAVE_FAILED');
    }
    if (!restart) {
      await api('/applications', 'POST', {
        id: 'report',
        action: 'disable',
        revision: current.revision,
      });
    } else {
      assert.equal(
        current.items.find((a: { id: string }) => a.id === 'report').state,
        'disabled',
      );
    }
    assert.ok(!(await names()).includes('report_endpoints_list'));
    const denied = await client
      .callTool({ name: 'report_endpoints_list', arguments: {} })
      .catch(() => null);
    assert.ok(denied === null || denied.isError);
    if(live){
      const blocked=await client.callTool({name:'settings_policy_get',arguments:{id:'report-retry'}});
      assert.ok(blocked.isError,'DISABLED_REPORT_RULE_VISIBLE');
    }
    if (restart)
      await api('/applications', 'POST', {
        id: 'report',
        action: 'enable',
        revision: current.revision,
      });
    if (process.env.OMNI_FUNCTIONS_ONLY === 'yes') {
      if(restart){
        const rule=await client.callTool({name:'settings_policy_get',arguments:{id:'report-retry'}});
        assert.ok(!rule.isError && (rule.structuredContent as {usingDefault:boolean}).usingDefault===false,'REPORT_RULE_RESTORE_FAILED');
        console.log('Verified isolated report policy after disable, restart and enable');
      }
      const group = JSON.parse(
        await readFile(new URL('./shop.bundle.json', import.meta.url), 'utf8'),
      );
      for (const member of group.workflows) {
        member.service.name = member.service.name.replace('biz_', 'biz_group_');
        delete member.service.starter;
      }
      if (!restart) {
        const preview = await api('/services/bundles/preview', 'POST', {
          package: group,
        });
        const draft = await api('/services/package/draft','POST',{
          package:group,review:preview.review,
        });
        const staged = await client.readResource({
          uri:'omniweaver://bundle-drafts/'+draft.id+'/full',
        });
        assert.equal(JSON.parse((staged.contents[0] as {text:string}).text).review,preview.review);
        const installed = await client.callTool({
          name: 'services_bundle_install',
          arguments: { package: draft.id, review: preview.review },
        });
        assert.ok(!installed.isError, 'BUNDLE_INSTALL_FAILED');
        const { bundles } = await api('/services?includePaused=1');
        assert.equal(bundles[0].members.length, 2);
        assert.equal(bundles[0].paused, true);
        await api('/services/bundles', 'POST', {
          key: group.key,
          action: 'resume',
          release: bundles[0].release,
        });
      }
      const [activeGroup] = (await api('/services/bundles?key=shop')).items;
      assert.equal(activeGroup.paused, false);
      const price = activeGroup.members.find(
        (m: { name: string }) => m.name === 'biz_group_estimate',
      );
      const quote = await api('/services/' + price.name, 'POST', {
        release: price.release,
        requestId: randomUUID(),
        input: { units: 4 },
        waitMs: 10000,
      });
      assert.equal(quote.output.total, 12);
      if (restart) {
        const stopped = await client.callTool({
          name: 'services_bundle_change',
          arguments: {
            key: group.key,
            release: activeGroup.release,
            action: 'withdraw',
          },
        });
        assert.ok(!stopped.isError, 'BUNDLE_WITHDRAW_FAILED');
        assert.ok(
          !(await names()).some((entry) => entry.startsWith('biz_group_')),
        );
      }
      const inventory = JSON.parse(
        await readFile(
          new URL('./inventory.bundle.json', import.meta.url),
          'utf8',
        ),
      );
      if (!restart) {
        const path = '/tmp/ow-smoke-releases/bundle.inventory.json';
        await writeFile(path,JSON.stringify(inventory),{flag:'wx'});
        const [file] = (await api('/services/releases')).items;
        assert.equal(file.id,inventory.key);
        assert.equal(file.status,'new');
        const releaseFile={kind:file.kind,id:file.id,digest:file.digest};
        const trial=await client.callTool({
          name:'services_bundle_preview',arguments:{package:{releaseFile}},
        });
        assert.ok(!trial.isError,'CATALOG_FIXTURE_PREVIEW');
        const installed = await api('/services/bundles/install', 'POST', {
          package:inventory,releaseFile,
          review:(trial.structuredContent as {review:string}).review,
        });
        const published = await client.callTool({name:'services_releases_list',arguments:{}});
        assert.equal((published.structuredContent as {items:{status:string}[]}).items[0].status,'current');
        await unlink(path);
        console.log('Verified dynamic bundle release across MCP and HTTP');
        const ready = await api('/services/bundles', 'POST', {
          key: inventory.key,
          release: installed.release,
          action: 'resume',
        });
        const writer = ready.members.find(
          (m: { name: string }) => m.name === 'biz_set_stock',
        );
        const receipt = await client.callTool({
          name: writer.name,
          arguments: {
            release: writer.release,
            requestId: randomUUID(),
            waitMs: 10000,
            input: { sku: 'SKU-01', quantity: 17 },
          },
        });
        assert.ok(!receipt.isError, 'INVENTORY_WRITE_FAILED');
        assert.equal(
          (receipt.structuredContent as { output: { quantity: number } }).output
            .quantity,
          17,
        );
      }
      const [stock] = (await api('/services/bundles?key=inventory')).items;
      const reader = stock.members.find(
        (m: { name: string }) => m.name === 'biz_get_stock',
      );
      const receipt = await api('/services/' + reader.name, 'POST', {
        release: reader.release,
        requestId: randomUUID(),
        waitMs: 10000,
        input: { sku: 'SKU-01' },
      });
      assert.equal(receipt.output.quantity, 17);
      const query = { kind: 'bundle', id: stock.key, release: stock.release };
      const exported = await api(
        '/services/export?' + new URLSearchParams(query),
      );
      assert.equal(exported.tables[0].publisher, 'biz_set_stock');
      assert.ok(!JSON.stringify(exported).includes('SKU-01'));
      const viaTool = await client.callTool({
        name: 'services_export',
        arguments: query,
      });
      assert.deepEqual(viaTool.structuredContent, exported);
      if (restart) {
        await api('/services/bundles', 'POST', {
          key: inventory.key,
          release: stock.release,
          action: 'withdraw',
        });
        const retained = await api('/tables/shop_stock/rows?key=SKU-01');
        assert.equal(retained.items[0].value.quantity, 17);
      }
      console.log(
        'Application table verified',
        restart ? 'restart and retained row' : 'MCP write and HTTP read',
      );
      const before = await api('/applications');
      const entry = (list: typeof before) =>
        list.items.find((a: { id: string }) => a.id === 'collection');
      assert.equal(entry(before).automation.paused, restart);
      const toggle = await client.callTool({
        name: 'platform_applications_change',
        arguments: {
          id: 'collection',
          revision: before.revision,
          action: restart ? 'resume_automation' : 'pause_automation',
        },
      });
      assert.ok(!toggle.isError, 'AUTOMATION_CHANGE_FAILED');
      const changed = await api('/applications');
      assert.equal(entry(changed).automation.paused, !restart);
      assert.equal(entry(changed).state, 'enabled');
      assert.ok((await names()).includes('sources_run'));
      const name = 'biz_source_triage';
      if (!restart) {
        const { revision } = await api('/applications');
        await api('/applications', 'POST', {
          id: 'repair',
          action: 'disable',
          revision,
        });
        assert.ok(!(await names()).includes('sources_repair'));
        const payload = JSON.parse(
          await readFile(
            new URL('./source-triage.application.json', import.meta.url),
            'utf8',
          ),
        );
        const { review } = await api('/services/package/preview', 'POST', {
          package: payload,
        });
        const saved = await api('/services/package/install', 'POST', {
          package: payload,
          review,
        });
        assert.ok(!(await names()).includes(name));
        await api('/services', 'POST', {
          name,
          release: saved.release,
          action: 'resume',
        });
        const { item: manual } = await api('/services/' + name);
        assert.equal(manual.automatic, false);
        assert.equal(manual.trigger, 'source_failure');
        const enabled = await client.callTool({
          name: 'services_change',
          arguments: {
            name,
            release: manual.release,
            action: 'enable_trigger',
          },
        });
        assert.ok(!enabled.isError, 'TRIGGER_ENABLE_FAILED');
        const source = await api('/sources', 'POST', {
          name: 'Triage fixture',
          type: 'custom',
          url: 'https://fixture.invalid',
          enabled: false,
          code: "export default async function():Promise<never>{throw new Error('fixture')}",
        });
        const failed = await api('/sources/' + source.id + '/run', 'POST');
        assert.equal(failed.status, 'failed');
        const { item } = await api('/services/' + name);
        let recorded = false;
        for (let i = 0; i < 100; i++) {
          const list = await api(
            '/services/' +
              name +
              '/history?release=' +
              item.release +
              '&sourceId=' +
              source.id,
          );
          if (list.items[0]?.status === 'succeeded') {
            recorded = true;
            break;
          }
          await delay(200);
        }
        assert.ok(recorded, 'TRIAGE_FIXTURE_ADMISSION');
        const history = await client.callTool({
          name: 'services_history',
          arguments: { name, release: item.release },
        });
        assert.equal(
          (history.structuredContent as { items: unknown[] }).items.length,
          1,
        );
        const config = await api('/applications');
        assert.ok(
          config.histories.some(
            (entry: { name: string }) => entry.name === name,
          ),
        );
        await api('/applications', 'POST', {
          id: 'repair',
          action: 'enable',
          revision: config.revision,
        });
      } else {
        const { item } = await api('/services/' + name);
        const list = await api(
          '/services/' + name + '/history?release=' + item.release,
        );
        assert.equal(list.items.length, 1);
        await api('/services', 'POST', {
          name,
          release: item.release,
          action: 'pause',
        });
        assert.ok(!(await names()).includes(name));
        assert.ok(
          !(await api('/applications')).histories.some(
            (entry: { name: string }) => entry.name === name,
          ),
        );
      }
      console.log(
        'Independent failure application checked',
        restart ? 'restart and pause' : 'automatic trigger and histories',
      );
    }
    console.log(
      'Application catalog and live MCP admission checked',
      empty ? 'empty' : restart ? 'restart' : 'default',
    );
  } finally {
    await client.close();
  }
}
async function verifyServices(restart: boolean) {
  const { Client, StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'isolated', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3000/mcp'), {
      requestInit: {
        headers: { authorization: 'Bearer ' + process.env.API_TOKEN },
      },
    }),
  );
  try {
    if (process.env.OMNI_FUNCTIONS_ONLY === 'yes') {
      const id='collection-catalog';
      const sourceId=await readFile(file,'utf8');
      const summaryName='collection__run_summary';
      const entry=(await api('/applications')).operationEntries.find((item:{name:string})=>item.name===summaryName);
      assert.equal(entry.target,'source');
      const path='/applications/operations/'+summaryName;
      const contract=await api(path);
      assert.equal(contract.release,entry.release);
      const input={sourceId,limit:1};
      const summary=await api(path,'POST',{input,release:entry.release});
      const mcpSummary=await client.callTool({name:summaryName,arguments:input});
      assert.ok(!mcpSummary.isError,'SOURCE_SUMMARY_ERROR');
      assert.deepEqual(mcpSummary.structuredContent,summary);
      assert.equal(summary.result['成功率'],'100.0%');
      await assert.rejects(api(path,'POST',{input,release:'old'}),/HTTP_409/);
      console.log('Read-only source action verified with HTTP and MCP '+(restart?'after restart':'after install'));
      async function matches(query:string){
        const result=await client.callTool({name:'sources_list',arguments:{query,catalogOnly:true}});
        assert.ok(!result.isError,'CATALOG_LOOKUP_FAILED');
        return (result.structuredContent as {items:{id:string}[]}).items.some(row=>row.id===sourceId);
      }
      if(!restart){
        assert.ok(await matches('https://fixture.invalid'));
        const original=await client.callTool({name:'settings_policy_get',arguments:{id}});
        const {code,sample,revision}=original.structuredContent as {code:string;sample:unknown;revision:string|null};
        const trial={id,code:code.replace("['name', 'url']","['name']"),sample};
        assert.notEqual(code,trial.code);
        const checked=await client.callTool({name:'settings_policy_preview',arguments:{trial}});
        const applied=await client.callTool({name:'settings_policy_change',arguments:{operation:{
          action:'save',trial,expectedRevision:revision,expectedHash:(checked.structuredContent as {hash:string}).hash,
        }}});
        assert.ok(!applied.isError,'CATALOG_CHANGE_FAILED');
      }
      assert.ok(!await matches('https://fixture.invalid'));
      assert.ok(await matches('Test'));
      console.log('Source catalog policy verified '+(restart?'after restart':'over MCP'));
    }
    const name = 'biz_calculate';
    if (!restart) {
      const save = await client.callTool({
        name: 'tasks_save',
        arguments: {
          definition: {
            name: 'Calculate',
            inputSchema: {
              type: 'object',
              properties: {
                n: { type: 'number' },
                sourceId: { type: 'string' },
              },
              required: ['n', 'sourceId'],
            },
            service: {
              name,
              target: 'source',
              description: 'Calculate a sum',
              outputNode: 'answer',
              starter: 'Enter one number.',
            },
            nodes: [
              {
                id: 'answer',
                name: 'Compute',
                outputSchema: { type: 'number' },
                code: "import type {TaskContext} from '@omniweaver/task';export default (ctx:TaskContext)=>(ctx.input as {n:number}).n+1;",
              },
            ],
          },
        },
      });
      assert.ok(!save.isError, 'SERVICE_FIXTURE_SAVE');
    }
    const listed = await client.listTools();
    assert.ok(
      listed.tools.some((tool) => tool.name === name),
      'SERVICE_FIXTURE_LIST',
    );
    const { item } = await api('/services/' + name);
    const sourceActions = await api('/services?target=source');
    const expectedNames =
      process.env.OMNI_FUNCTIONS_ONLY === 'yes' && !restart
        ? [name, 'biz_source_triage']
        : [name];
    assert.deepEqual(
      sourceActions.items.map((entry: { name: string }) => entry.name).sort(),
      expectedNames.sort(),
    );
    const calculate = sourceActions.items.find(
      (entry: { name: string }) => entry.name === name,
    );
    assert.equal(calculate.release, item.release);
    assert.equal(calculate.target, 'source');
    const gallery = await api('/services?starters=1&limit=12');
    assert.equal(gallery.items.length, 1);
    assert.equal(gallery.items[0].release, item.release);
    assert.equal(gallery.items[0].starter, 'Enter one number.');
    assert.equal('inputSchema' in gallery.items[0], false);
    const prompts = await client.listPrompts();
    assert.ok(
      prompts.prompts.some((item) => item.name === 'omniweaver:' + name),
    );
    assert.ok(
      prompts.prompts.some((item) => item.name === 'omniweaver:business-app'),
    );
    const input = {
      release: item.release,
      requestId: randomUUID(),
      input: { n: 41, sourceId: await readFile(file, 'utf8') },
      waitMs: 10000,
    };
    const invocation = await client.callTool({ name, arguments: input });
    assert.ok(!invocation.isError, 'SERVICE_FIXTURE_CALL');
    assert.equal(item.path, '/api/services/' + name);
    const receipt = await api('/services/' + name, 'POST', input);
    assert.equal(receipt.output, 42);
    assert.equal(
      receipt.runId,
      (invocation.structuredContent as { runId: string }).runId,
    );
    const rule = await client.callTool({
      name: 'settings_policy_get',
      arguments: { id: 'repair' },
    });
    const { sample, code, revision, declarations } = rule.structuredContent as {
      declarations: string;
      sample: unknown;
      code: string;
      revision: string | null;
    };
    assert.match(declarations, /export type Input/);
    assert.ok(!declarations.includes('export default'));
    assert.match(code, /@omniweaver\/policy/);
    const trial = {
      id: 'repair',
      code: restart ? code : code.replace('>= 240', '>= 500'),
      sample,
    };
    const evaluation = await client.callTool({
      name: 'settings_policy_preview',
      arguments: { trial },
    });
    const result = evaluation.structuredContent as {
      decision: boolean;
      hash: string;
    };
    assert.equal(result.decision, false);
    if (!restart) {
      const update = await client.callTool({
        name: 'settings_policy_change',
        arguments: {
          operation: {
            action: 'save',
            trial,
            expectedHash: result.hash,
            expectedRevision: null,
          },
        },
      });
      assert.ok(!update.isError, 'POLICY_FIXTURE_SAVE');
    } else assert.ok(revision);
    const id = 'research-flow';
    const flow = (
      await client.callTool({
        name: 'settings_policy_get',
        arguments: { id },
      })
    ).structuredContent as {
      sample: unknown;
      code: string;
      revision: string | null;
    };
    const proposed = {
      id,
      sample: flow.sample,
      code: restart
        ? flow.code
        : flow.code
            .replace('explorationPercent: 65', 'explorationPercent: 48')
            .replace('tableSampleRows: 6', 'tableSampleRows: 1'),
    };
    const checked = (
      await client.callTool({
        name: 'settings_policy_preview',
        arguments: { trial: proposed },
      })
    ).structuredContent as {
      hash: string;
      decision: { explorationPercent: number; tableSampleRows: number };
    };
    assert.equal(checked.decision.explorationPercent, 48);
    assert.equal(checked.decision.tableSampleRows, 1);
    if (!restart) {
      const saved = await client.callTool({
        name: 'settings_policy_change',
        arguments: {
          operation: {
            action: 'save',
            trial: proposed,
            expectedRevision: null,
            expectedHash: checked.hash,
          },
        },
      });
      assert.ok(!saved.isError, 'FLOW_FIXTURE_SAVE');
      const resource = await client.callTool({
        name: 'topics_page_template',
        arguments: { section: 'tasks' },
      });
      const { page } = resource.structuredContent as { page: unknown };
      const publication = await client.callTool({
        name: process.env.OMNI_FUNCTIONS_ONLY==='yes'?'topics__team_fixture':'topics_save',
        arguments: { definition: { name: 'Operations', page } },
      });
      assert.ok(!publication.isError, 'PAGE_FIXTURE_SAVE');
      const method = await client.callTool({
        name: 'settings_guidance_change',
        arguments: {
          operation: {
            action: 'save',
            expectedRevision: null,
            definition: {
              id: 'method-business-app',
              description: 'Fixture',
              content: 'ADDED_FOR_TEST',
            },
          },
        },
      });
      assert.ok(!method.isError, 'METHOD_FIXTURE_SAVE');
    } else assert.ok(flow.revision);
    const inventory = await api(
      '/topics/directory?section=tasks&query=Calculate',
    );
    assert.equal(inventory.items[0].value.id, item.taskId);
    assert.equal(inventory.items[0].value.status, 'succeeded');
    const topic=(await api('/topics')).items[0];
    assert.equal(topic.entry, 'tasks');
    if(process.env.OMNI_FUNCTIONS_ONLY==='yes'){
      assert.equal(topic.name,'Team Operations');
      console.log('Release write variant verified '+(restart?'after restart':'over MCP'));
    }
    const method = await client.getPrompt({
      name: 'omniweaver:business-app',
      arguments: { task: 'Inspect the form' },
    });
    assert.ok(JSON.stringify(method).includes('ADDED_FOR_TEST'));
    console.log(
      'Verified editable workflow, method and management page bindings',
    );
    console.log(
      restart
        ? 'Recovered service and custom repair policy'
        : 'Verified native MCP publication, isolated policy and idempotent HTTP invocation',
    );
  } finally {
    await client.close();
  }
}
for (let i = 0; i < 50; i++) {
  const ready = await fetch('http://web/')
    .then((r) => r.ok)
    .catch(() => false);
  if (ready) break;
  await delay(200);
}
assert.equal((await fetch('http://web/api/settings')).status, 403);
const file = '/app/data/runtime/fixture-id';
if (process.argv[2] === '--sweep') {
  const batch = Number(process.argv[3]);
  assert.ok(Number.isInteger(batch) && batch >= 0 && batch < 10);
  const start = Date.now();
  const ids = [];
  for (let n = 0; n < 100; n++) {
    const index = batch * 100 + n;
    const source = await api('/sources', 'POST', {
      name: 'Synthetic ' + index,
      type: 'custom',
      contentKind: 'record',
      enabled: false,
      url: 'https://fixture.invalid/' + index,
      config: { index },
      code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
      export default async function collect${index % 20}(ctx:CollectorContext){
       const id=String((ctx.config as {index:number}).index);
       return Array.from({length:20},(_,n)=>({externalId:'row-'+n,content:(id+'-'+n+'-').padEnd(4096,'x')}));
      }`,
    });
    ids.push(source.id);
  }
  const created = Date.now();
  for (const [n, id] of ids.entries()) {
    const run = await api('/sources/' + id + '/run', 'POST');
    assert.equal(run.status, 'succeeded');
    const items = await api('/sources/' + id + '/items?limit=20');
    assert.equal(items.length, 20);
    const expected = new Set(
      Array.from({ length: 20 }, (_, i) =>
        (batch * 100 + n + '-' + i + '-').padEnd(4096, 'x'),
      ),
    );
    for (const row of items) assert.ok(expected.delete(row.content));
    assert.equal(expected.size, 0);
  }
  const catalog = await api('/sources/catalog');
  assert.equal(catalog.sources.length, 101 + batch * 100);
  console.log(
    'Verified ' +
      (batch + 1) * 100 +
      ' manual sources, ' +
      (batch + 1) * 2000 +
      ' items. Last batch setup ' +
      (created - start) +
      'ms, collection and readback ' +
      (Date.now() - created) +
      'ms',
  );
} else if (process.argv.includes('--recover')) {
  await verifyInstallation(true);
  const id = await readFile(file, 'utf8');
  assert.equal(
    (await api('/sources/' + id + '/run', 'POST')).status,
    'succeeded',
  );
  assert.equal((await api('/sources/' + id + '/items'))[0].content, '2');
  assert.equal(
    (await api('/settings/llm/adapters?key=fixture')).definition.name,
    'Fixture',
  );
  await verifyServices(true);
  console.log('Restart retained the workspace and model adapter');
} else {
  await verifyInstallation(false);
  const source = await api('/sources', 'POST', {
    name: 'Test',
    url: 'https://fixture.invalid',
    type: 'custom',
    enabled: false,
    code: `import fs from 'node:fs';export default async()=>{const n=fs.existsSync('count')?Number(fs.readFileSync('count','utf8'))+1:1;fs.writeFileSync('count',String(n));return [{externalId:'test',content:String(n)}]}`,
  });
  assert.equal(
    (await api('/sources/' + source.id + '/run', 'POST')).status,
    'succeeded',
  );
  assert.equal((await api('/sources/' + source.id + '/items'))[0].content, '1');
  await writeFile(file, source.id);
  await verifyServices(false);
  let runtimeChecked = false;
  let applicationsChecked = false;
  const upstream = createServer(async (req, res) => {
    if (
      req.url === '/v1/catalog' &&
      req.method === 'GET' &&
      req.headers['x-key'] === 'fixture-only'
    ) {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"names":["sample"]}');
      return;
    }
    if (req.url !== '/v1/answer' || req.headers['x-key'] !== 'fixture-only') {
      res.writeHead(400).end();
      return;
    }
    let text = '';
    for await (const chunk of req) text += chunk;
    if (!JSON.parse(text).query) {
      res.writeHead(422).end();
      return;
    }
    const query = JSON.parse(text).query;
    if (query.stream) {
      const results = query.messages.filter(
        (m: { role: string }) => m.role === 'tool',
      );
      const probing = query.tools?.some(
        (t: { function: { name: string } }) => t.function.name === 'probe',
      );
      if (!probing && results.length)
        runtimeChecked =
          JSON.stringify(results).includes('node-process') &&
          JSON.stringify(results).includes('workingSetBytes');
      if (!probing && results.length === 2)
        applicationsChecked =
          JSON.stringify(results[1]).includes('installedVersion') &&
          JSON.stringify(results[1]).includes('repair');
      const calling = results.length < 2;
      const args = probing
        ? {
            value: results.length
              ? JSON.parse(results[0].content).nextValue
              : 'ok',
          }
        : results.length
          ? { name: 'platform_applications_list', input: {} }
          : {};
      const delta = calling
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'step-' + results.length,
                type: 'function',
                function: {
                  name: probing
                    ? 'probe'
                    : results.length
                      ? 'platform_tool_call'
                      : 'platform_runtime',
                  arguments: JSON.stringify(args),
                },
              },
            ],
          }
        : { content: probing ? 'OK' : 'fixture-chat-confirmed' };
      const event = (value: unknown, finish_reason: string | null) =>
        JSON.stringify({
          id: 'test',
          model: 'sample',
          created: 123,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: value, finish_reason }],
        });
      const lines =
        [
          event(delta, null),
          event({}, calling ? 'tool_calls' : 'stop'),
          '[DONE]',
        ].join('\n') + '\n';
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(lines.slice(0, 25));
      res.end(lines.slice(25));
      return;
    }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end('{"answer":"fixture-confirmed"}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  try {
    const address = upstream.address();
    if (!address || typeof address === 'string') throw Error();
    const definition = {
      key: 'fixture',
      name: 'Fixture',
      keyHeader: 'x-key',
      code: `import type {Context,Output} from '@omniweaver/model';
  export default async function(ctx:Context):Promise<Output>{
    if(ctx.operation==='models'){
      if(ctx.phase==='request')return {path:'catalog',body:null};
      if(ctx.phase==='response')return {body:{data:(ctx.body as {names:string[]}).names.map(id=>({id}))}};
    }
    if(ctx.phase==='request')return {path:'answer',body:{query:ctx.body}};
    if(ctx.phase==='stream'){
      let pending='';
      for(;;){
        const text=await ctx.read();
        if(text===null)break;
        const lines=(pending+text).split('\\n');
        pending=lines.pop()!;
        for(const line of lines)await ctx.emit('data: '+line+'\\n\\n');
      }
      return null;
    }
    return {body:{model:'sample',choices:[{message:{role:'assistant',content:(ctx.body as {answer:string}).answer},finish_reason:'stop'}]}};
  }`,
    };
    const saved = await api('/settings/llm/profiles', 'PUT', {
      action: 'save',
      endpoint: 'http://127.0.0.1:' + address.port + '/v1',
      model: 'sample',
      apiKey: 'fixture-only',
    });
    const preview = await api('/settings/llm/adapters', 'POST', { definition });
    const catalog = await api('/settings/llm/models', 'POST', {
      profileId: saved.savedProfileId,
      adapterDraft: definition,
    });
    assert.deepEqual(catalog.models, ['sample']);
    const draft = await api('/settings/llm/test', 'POST', {
      profileId: saved.savedProfileId,
      adapterDraft: definition,
      mode: 'tools',
    });
    assert.equal(draft.adapterRevision, 'draft');
    assert.match(draft.adapterHash, /^[a-f0-9]{64}$/);
    assert.equal(draft.adapterHash, preview.hash);
    assert.equal(draft.reply, 'fixture-confirmed');
    const publication = await api('/settings/llm/adapters', 'PUT', {
      action: 'save',
      expectedRevision: null,
      expectedHash: draft.adapterHash,
      definition,
    });
    await api('/settings/llm/profiles', 'PUT', {
      action: 'save',
      id: saved.savedProfileId,
      adapterKey: definition.key,
      expectedAdapterRevision: publication.revision,
    });
    const probe = await api('/settings/llm/test', 'POST', {
      profileId: saved.savedProfileId,
      mode: 'tools',
    });
    assert.equal(probe.reply, 'fixture-confirmed');
    assert.equal(probe.adapterHash, draft.adapterHash);
    assert.equal(probe.adapterRevision, publication.revision);
    const updatedModel = await api('/settings/llm', 'PUT', {
      backgroundEnabled: true,
    });
    assert.equal(updatedModel.llm.backgroundEnabled, true);
    assert.equal(updatedModel.llm.enabled, false);
    const chat = await api('/agent/chat', 'POST', {
      message:
        'Check executor status with platform_runtime and list installed applications',
    });
    assert.ok(
      JSON.stringify(chat).includes('fixture-chat-confirmed') && runtimeChecked,
      'CHAT_FIXTURE_ERROR',
    );
    assert.ok(applicationsChecked, 'CHAT_APPLICATIONS_ERROR');
    const task = await api('/tasks', 'POST', {
      definition: {
        name: 'Diagnostic',
        nodes: [
          {
            id: 'answer',
            name: 'Ask',
            code: `import type {TaskContext, Json} from '@omniweaver/task'; export default async function(ctx:TaskContext):Promise<Json>{return ctx.ai.run('test')}`,
          },
        ],
      },
    });
    const start = await api('/tasks/' + task.taskId + '/run', 'POST', {
      revision: task.revision,
      requestId: randomUUID(),
    });
    for (let i = 0; i < 150; i++) {
      const { run } = await api('/task-runs/' + start.runId);
      if (run.status !== 'running') {
        assert.equal(run.status, 'succeeded');
        assert.match(JSON.stringify(run.steps), /fixture-confirmed/);
        break;
      }
      if (i === 149) throw Error('TASK_FIXTURE_TIMEOUT');
      await delay(200);
    }
    const parent = (await api('/topics')).items.find((row:{entry:string})=>row.entry==='tasks');
    assert.ok(parent,'WORKFLOW_TOPIC_MISSING');
    const direct = await api('/tasks', 'POST', {
      topic:{id:parent.id,revision:parent.revision},
      definition: {
        name: 'Direct model fixture',
        nodes: [
          {
            id: 'direct',
            name: 'Ask directly',
            modelCall: { prompt: 'test direct' },
          },
        ],
      },
    });
    const linked = (await api('/topics/'+parent.id)).topic;
    assert.ok(linked.taskIds.includes(direct.taskId));
    assert.equal(linked.revision,parent.revision+1);
    const change = async (id:string,action:string)=>api('/applications','POST',{
      id,action,revision:(await api('/applications')).revision,
    });
    await change('chat','disable');
    await change('workflows','disable');
    await assert.rejects(api('/agent/chat','POST',{message:'disabled'}),/HTTP_404/);
    await assert.rejects(api('/tasks','POST',{}),/HTTP_404/);
    const operation = await api('/tasks/' + direct.taskId + '/run', 'POST', {
      revision: direct.revision,
      requestId: randomUUID(),
    });
    for (let i = 0; i < 150; i++) {
      const { run } = await api('/task-runs/' + operation.runId);
      if (run.status !== 'running') {
        assert.equal(run.status, 'succeeded');
        assert.equal(run.steps[0].output, 'fixture-confirmed');
        break;
      }
      if (i === 149) throw Error('MODEL_FIXTURE_TIMEOUT');
      await delay(200);
    }
    await change('workflows','enable');
    await change('chat','enable');
    console.log('Topic workflow called the model with chat and editor disabled');
    console.log(
      'Standard mode collected, converted a custom model call and completed both direct and code-based model workflows',
    );
  } finally {
    upstream.closeAllConnections();
    upstream.close();
  }
}
