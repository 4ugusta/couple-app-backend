#!/bin/bash
# Run once by Augusta in AWS CloudShell, as an admin, after the Pulse server exists. 30 Nov 2026.
#
#   bash narrow-agent.sh <instance-id> <security-group-id> <cloudfront-distribution-id> <bucket-name>
#
# Replaces the PulseDeploy policy (from grant-agent.sh) with one that names the exact Pulse resources, so the
# agent key can no longer launch servers, allocate addresses, write tags or trust a "product=pulse" tag that
# could be put on another server (security review, 30 Nov 2026). What is left is what day-to-day work needs:
#   - upload releases and read backups in the one Pulse bucket;
#   - run commands on the one Pulse server and read their results;
#   - write the server's settings under /pulse/*;
#   - open and close ports on the one Pulse security group;
#   - read and change the one Pulse CloudFront distribution (origin over HTTPS).
# The IDs are passed in rather than written here because this repository is public.
set -euo pipefail
INSTANCE="$1"; SG="$2"; DIST="$3"; BUCKET="$4"
ACCT=$(aws sts get-caller-identity --query Account --output text)
ARN="arn:aws:iam::${ACCT}:policy/PulseDeploy"

cat > /tmp/pulse-deploy-narrow.json <<EOF
{"Version":"2012-10-17","Statement":[
  {"Sid":"Bucket","Effect":"Allow","Action":"s3:ListBucket","Resource":"arn:aws:s3:::${BUCKET}"},
  {"Sid":"BucketObjects","Effect":"Allow","Action":["s3:GetObject","s3:PutObject"],"Resource":"arn:aws:s3:::${BUCKET}/*"},
  {"Sid":"Commands","Effect":"Allow","Action":"ssm:SendCommand","Resource":["arn:aws:ssm:ap-south-1::document/AWS-RunShellScript","arn:aws:ec2:ap-south-1:${ACCT}:instance/${INSTANCE}"]},
  {"Sid":"CommandResults","Effect":"Allow","Action":["ssm:GetCommandInvocation","ssm:ListCommandInvocations"],"Resource":"*"},
  {"Sid":"Settings","Effect":"Allow","Action":["ssm:PutParameter","ssm:GetParameter"],"Resource":"arn:aws:ssm:ap-south-1:${ACCT}:parameter/pulse/*"},
  {"Sid":"Ports","Effect":"Allow","Action":["ec2:AuthorizeSecurityGroupIngress","ec2:RevokeSecurityGroupIngress"],"Resource":"arn:aws:ec2:ap-south-1:${ACCT}:security-group/${SG}"},
  {"Sid":"Edge","Effect":"Allow","Action":["cloudfront:GetDistribution","cloudfront:GetDistributionConfig","cloudfront:UpdateDistribution","cloudfront:CreateInvalidation"],"Resource":"arn:aws:cloudfront::${ACCT}:distribution/${DIST}"}
]}
EOF

# A managed policy keeps at most five versions: drop the oldest non-default one when full.
if [ "$(aws iam list-policy-versions --policy-arn "$ARN" --query 'length(Versions)' --output text)" -ge 5 ]; then
  OLD=$(aws iam list-policy-versions --policy-arn "$ARN" --query 'Versions[?IsDefaultVersion==`false`] | sort_by(@,&CreateDate)[0].VersionId' --output text)
  aws iam delete-policy-version --policy-arn "$ARN" --version-id "$OLD"
fi
aws iam create-policy-version --policy-arn "$ARN" --policy-document file:///tmp/pulse-deploy-narrow.json --set-as-default >/dev/null
echo "Done: PulseDeploy now covers only ${INSTANCE}, ${SG}, ${DIST} and ${BUCKET}. Tell Claude to go on."
