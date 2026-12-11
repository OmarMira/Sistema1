import { defineConfig } from 'vitest/config';
import path from 'node:path';
process.env.DATABASE_URL='postgresql://blocked:blocked@127.0.0.1:1/never_connect';
export default defineConfig({envDir:false,resolve:{alias:{'@':path.resolve(__dirname,'src'),'server-only':path.resolve(__dirname,'node_modules/next/dist/compiled/server-only/empty')}},test:{include:['tests/services/entity-classifier.test.ts','tests/services/entity-role-identity.test.ts','tests/services/confirmed-relationship.test.ts','tests/components/ConfirmedRelationshipNotice.test.tsx'],globalSetup:[],setupFiles:[],fileParallelism:false,isolate:true}});
