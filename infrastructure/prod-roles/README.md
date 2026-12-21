# Production roles, one per function

`template.yaml` defines a narrow IAM role for each production Lambda (security review, December 2026, finding 5). It replaces two shared, broad roles:

| Today | Used by | Too broad because |
|---|---|---|
| `Ticketing-role-fn9tihfz` | QRScanner, getSquareOrders | AmazonS3FullAccess, AmazonSESFullAccess, AmazonSNSFullAccess, `GetSecretValue` on every secret in us-east-2 (the database superuser and the support inbox's keys included) |
| `lambda-pg-sftp-execution-role` | marketingEngine, DailyPgQueryAndSftp, expireQRCodeSquareModifiers, clientReporting, clientSetup_Teardown | SecretsManagerReadWrite, AmazonS3FullAccess |

Each new role allows only what that function's code calls (the same as the bootstrap templates test environments run on), plus explicit denies: QRScanner, getSquareOrders and textingOpt_In-Opt_Out can never read the `indietix` superuser secret, and no venue-bucket rule reaches the CloudTrail or inbound-mail buckets (their names also start with `indietix-`).

## Rollout (production, quiet weekday, one function at a time)

1. **Create the stack** (nothing changes yet; IAM roles are free):
   `aws cloudformation deploy --region us-east-2 --stack-name indietix-prod-roles --template-file prod-roles/template.yaml --capabilities CAPABILITY_NAMED_IAM`
2. **Save the revert anchor**: `aws lambda get-function-configuration --function-name <fn> --query Role` for each function into `.prod-backups/<date>-prod-roles/`.
3. **Switch the lowest-risk function first**, then watch it through its next real run before the next:
   1. clientReporting (run it by hand)
   2. expireQRCodeSquareModifiers (runs every 30 minutes)
   3. marketingEngine (next scheduled run, or invoke it)
   4. DailyPgQueryAndSftp (the 11:55 PM run; check the FTP lines and the `-bdor` upload)
   5. textingOpt_In-Opt_Out: attach `indietix-prod-deny-db-superuser-secret` to its existing role
   6. getSquareOrders (a cheap real purchase, then refund: ticket PDF, email, text)
   7. QRScanner (log in, Tickets, a poster upload, Client Settings logo, an event-page rebuild, Insights, the status page)
   8. clientSetup_Teardown (only matters at the next onboarding; try it on a test venue first)

   Switch: `aws lambda update-function-configuration --region us-east-2 --function-name <fn> --role <role ARN from the stack outputs>`
4. **Revert** any function by setting its old role back (step 2). Keep the old roles until every function has run a week on its new one, then remove them.

Anything refused shows up as `AccessDenied` in the function's logs and trips its error alarm; add the missing permission to the template rather than widening a wildcard.
