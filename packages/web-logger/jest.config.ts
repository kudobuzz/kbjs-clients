import { Config } from '@jest/types';

const config: Config.InitialOptions = {
  verbose: true,
  transform: {
    '^.+\\.(ts|tsx)$': 'ts-jest'
  },
  testTimeout: 10000,
  // The example app has its own package.json and node_modules
  modulePathIgnorePatterns: ['<rootDir>/example'],
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/example']
};
export default config;
