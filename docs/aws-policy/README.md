# The AWS deploy policy

`lightsail.json` is the least-permission policy an AWS identity needs for
`eden` `--target aws` commands. STS `GetCallerIdentity` plus Lightsail
actions only: it cannot touch EC2, ECS, RDS, IAM or the rest of the account.
Attach it to the IAM identity whose credentials you deploy with, in the
account the server belongs in. Attaching IAM policies is an administrator's
job.

**Before you attach it, substitute two values.** The ARN fields in the file
carry the literal strings `AWS_ACCOUNT_ID` and `AWS_REGION`. Replace every
`AWS_ACCOUNT_ID` with the account's 12-digit account id and every
`AWS_REGION` with the region you deploy to, for example `us-east-1`:

```sh
ACCOUNT_ID=123456789012   # your 12-digit AWS account id
REGION=us-east-1          # the region you deploy to
sed -e "s/AWS_ACCOUNT_ID/$ACCOUNT_ID/g" -e "s/AWS_REGION/$REGION/g" \
  lightsail.json > lightsail-substituted.json
```

Then create the policy from `lightsail-substituted.json` and attach it to
the identity (IAM console: Policies → Create policy → JSON, paste the file's
contents, then attach it to the user or role).

Some statements cannot be narrowed further: identity verification, the
creation actions (`CreateInstances`, `AllocateStaticIp`) and the snapshot
listing accept no resource scope, because AWS offers none. Three more —
`GetInstance`, `GetStaticIp` and `EnableAddOn` — accept no resource scope
either; for those the policy substitutes the only narrowing AWS offers, the
`aws:RequestedRegion` condition bound to the same `AWS_REGION` you
substitute, so they cannot be used in any other region. `AttachStaticIp`
appears in two statements because AWS requires the permission on both the
instance and the address. `TagResource` sits with the instance mutations
because `CreateInstances` carries the server's birth tag, and AWS lists the
tagging permission as a required dependent action of the create — without
it the create itself is denied. Within Lightsail the identity can create
servers of any size; the policy is not a cost control.

Eden never attaches policies itself, and a denied action fails the command
with `EVE_LS_ACCESS_DENIED` naming the exact action missing.

Return to [Deploy to AWS](../aws.md).
