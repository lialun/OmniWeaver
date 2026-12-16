export type Input = {
  tokenHost: string;
  profileId: string;
  grant: 'authorization_code' | 'device_code';
};
export type Decision = {
  encoding: 'form' | 'json';
  codeField: string;
};
