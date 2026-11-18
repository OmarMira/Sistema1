import {defineConfig} from 'vitest/config';
import base from './vitest.reviewed-bank-rules.config';
export default defineConfig({...base,test:{...base.test,include:[
 ...(base.test!.include as string[]), 'tests/api/bank-rules-reviewed-activate.test.ts',
]}});
