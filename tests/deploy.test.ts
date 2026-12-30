import { strict as assert } from "node:assert";
import { readFileSync, existsSync } from "node:fs";
import { test } from "node:test";
test("AC-01 / AC-20 默认为主网，端口仅限回环，数据库与密钥分别挂卷", () => {
  const read = (path:string) => existsSync(path) ? readFileSync(path,"utf8") : "";
  const compose = read("docker-compose.yml");
  assert.match(compose,/127\.0\.0\.1:/);
  assert.match(compose,/mirror_data:\/app\/data/);
  assert.match(compose,/mirror_keys:\/app\/keys/);
  assert.match(read(".env.example"),/^HL_NETWORK=mainnet$/m);
  assert.doesNotMatch(read(".env.example"),/[0-9a-f]{64}/i);
  assert.match(read(".dockerignore"),/^\.env\*$/m);
});
