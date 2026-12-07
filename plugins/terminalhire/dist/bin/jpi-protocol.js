#!/usr/bin/env node
import"../chunk-I7XXYURA.js";function printUsage(){console.log(""),console.log("Usage: terminalhire protocol <register|unregister|status>"),console.log(""),console.log("  register     Register th:// and terminalhire:// claim links for this OS"),console.log("  unregister   Remove the registration"),console.log("  status       Show whether claim links are currently registered"),console.log("")}async function run(){let verb=process.argv.slice(2)[0];if(verb==="--help"||verb==="-h"){printUsage();return}try{let{registerScheme,unregisterScheme,schemeStatus}=await import("../src/protocol.js");if(verb==="register"){let result=registerScheme();result.ok?console.log(`
  Registered th:// and terminalhire:// claim links for this OS.
`):(console.error(`
  Could not register (${result.reason??"unknown error"}).
`),process.exit(1));return}if(verb==="unregister"){unregisterScheme(),console.log(`
  Removed th:// and terminalhire:// claim-link registration.
`);return}if(verb==="status"){let status=schemeStatus();console.log(""),console.log(`  th:// claim links: ${status.registered?"registered":"not registered"} (${status.platform})`),console.log("");return}printUsage()}catch(err){console.error("terminalhire protocol error:",err&&err.message?err.message:err),process.exit(1)}}export{run};
