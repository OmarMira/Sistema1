import {defineConfig} from 'vitest/config';
import base from './vitest.bank-account-rules.config';
export default defineConfig({...base,test:{...base.test,include:[
 ...base.test!.include!, 'tests/services/reviewed-rule-matching.test.ts',
]}});
