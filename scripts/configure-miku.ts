/** Create a private initial installation configuration without starting chat. */
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { startupConfigSchema } from '../src/startup.ts'
import { verifyInstalledBuild } from '../src/build-manifest.ts'
const [directory, gatewayURL] = process.argv.slice(2).filter(arg=>arg!=='--')
const gatewayKey = process.env.MIKU_GATEWAY_KEY?.trim()
if (!directory || !gatewayURL || !gatewayKey) throw new Error('Provide runtime directory, gateway URL and MIKU_GATEWAY_KEY')
const root = resolve(directory), app = join(root,'app')
const manifest = await verifyInstalledBuild(app)
const credential = join(root,'credentials/gateway.key')
const config = startupConfigSchema.parse({application:{dataDirectory:join(root,'data'),database:join(root,'data/controller.sqlite'),
  gateway:{gatewayURL,timeoutMs:120000,maxRequestBytes:50331648,maxResponseBytes:16777216},
  availability:{quotaCooldownMs:60000,listingRefreshMs:60000,missingRefreshMs:60000,gatewayCooldownMs:60000},
  agent:{runtimeVersion:manifest.runtimeVersion,executionTimeoutMs:600000,maxExecutionEvents:1000,contextLimit:262144,outputLimit:8192},
  maxToolCalls:8,maintenanceMs:1000},credentials:{gateway:credential},console:{port:31080,maxBodyBytes:33554432,
    dashboardAssets:{html:join(app,'console/dashboard.html'),javascript:join(app,'console/dashboard.js'),css:join(app,'console/dashboard.css')}}})
for (const name of ['config','credentials','data']) await mkdir(join(root,name),{recursive:true})
await writeFile(credential,gatewayKey+'\n',{flag:'wx',mode:0o600})
await writeFile(join(root,'config/controller.json'),JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600})
console.log('Private configuration created; select a model and enable chat in the dashboard after startup')
