#!/usr/bin/env node
import{openInBrowser}from"../chunk-DKEQFT6T.js";import{readConfig,writeConfig}from"../chunk-BOF7RMEW.js";import{resolveOAuthBase}from"../chunk-VF2VCK25.js";import"../chunk-WKKAKU2M.js";import"../chunk-I7XXYURA.js";import{createInterface}from"readline";var PROMPT=["","  Connect with other builders?","","  See peers and posters building what you're building \u2014 from a profile that","  never leaves your machine. The only thing ever sent is anonymous: the","  matched person's public username, never yours, never your profile or fingerprint.","","  Change it anytime: terminalhire config --connect on|off","","  Opt in? [y/N]: "].join(`
`);function buildSupplyPrompt(login){return["","  Let other builders find you too?","",`  Publish your verifiable r\xE9sum\xE9 (${login?`terminalhire.com/r/${login}`:"terminalhire.com/r/<your-login>"}) \u2014 it lists you in the`,"  builder directory so matches are mutual. You'll confirm in your browser; nothing","  is published until you click publish there. Open it now? [y/N]: "].join(`
`)}async function maybePromptPeerConnect({input=process.stdin,output=process.stdout,isInteractive=!!(process.stdin.isTTY&&process.stdout.isTTY),login,openUrl=openInBrowser,ask}={}){let promptOnce=ask?async q=>String(await ask(q)??"").trim().toLowerCase():async q=>{let rl=createInterface({input,output}),a=await new Promise(resolve=>{rl.question(q,x=>{rl.close(),resolve(x)})});return String(a).trim().toLowerCase()},cfg=readConfig();if(cfg.peerConnectPrompted)return{prompted:!1,peerConnect:cfg.peerConnect===!0,resumePublishPrompted:cfg.resumePublishPrompted===!0,resumePublishOpened:!1};if(!isInteractive)return{prompted:!1,peerConnect:cfg.peerConnect===!0,resumePublishPrompted:cfg.resumePublishPrompted===!0,resumePublishOpened:!1};let answer=await promptOnce(PROMPT),optedIn=answer==="y"||answer==="yes";writeConfig({peerConnect:optedIn,peerConnectPrompted:!0}),output.write(optedIn?`
  Peer-connect ON \u2014 peers & posters may surface in your spinner.
  Turn it off anytime: terminalhire config --connect off

`:`
  Peer-connect stays OFF. Enable anytime: terminalhire config --connect on

`);let resumePublishOpened=!1;if(optedIn&&cfg.resumePublishPrompted!==!0){let supplyAnswer=await promptOnce(buildSupplyPrompt(login)),wantsPublish=supplyAnswer==="y"||supplyAnswer==="yes";if(writeConfig({resumePublishPrompted:!0}),wantsPublish){let next="/dashboard?publish=1",url=null;try{url=`${resolveOAuthBase()}/api/auth/github?next=${encodeURIComponent(next)}`}catch(err){output.write(`
  Cannot open the publish confirmation: ${err instanceof Error?err.message:String(err)}
  You stay viewer-only for now \u2014 publish later from terminalhire.com/dashboard.

`)}url!==null&&(output.write(`
  Opening your browser to confirm \u2014 nothing is published until you click
  publish there: ${url}
  (You can also publish anytime from terminalhire.com/dashboard.)

`),openUrl(url),resumePublishOpened=!0)}else output.write(`
  No worries \u2014 you stay viewer-only (not listed in the directory).
  Publish anytime from terminalhire.com/dashboard.

`)}return{prompted:!0,peerConnect:optedIn,resumePublishPrompted:readConfig().resumePublishPrompted===!0,resumePublishOpened}}export{maybePromptPeerConnect};
