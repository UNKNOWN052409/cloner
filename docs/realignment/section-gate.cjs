import("../../scripts/check-repository-contracts.mjs").then(({ checkContracts }) => {
  const result = checkContracts(process.cwd());
  console.log(JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
