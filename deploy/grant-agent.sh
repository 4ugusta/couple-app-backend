#!/bin/bash
# One time, run by Augusta in AWS CloudShell (console, top bar, the >_ icon), as an admin. 30 Nov 2026.
#
# The agent's key (agent-ops) is least-privilege on purpose and may not create IAM roles. This script:
#   1. creates the role the Pulse server runs as (pulse-ec2): Systems Manager access, plus read of its own
#      settings (/pulse/*) and its own bucket (pulse-ops-*);
#   2. gives agent-ops a policy named PulseDeploy that allows only what backend/deploy/aws.py does, limited
#      to resources named or tagged "pulse": one bucket, one small server in Mumbai, its address, its
#      CloudFront distribution and settings, and commands on that one server.
# Tags can only be written while creating (ec2:CreateAction), so the "product=pulse" tag that SendCommand trusts
# cannot be put on an existing server (security review, 30 Nov 2026). After provisioning, narrow-agent.sh replaces
# this policy with one pinned to the exact server, bucket and distribution.
# Nothing here touches any other product's resources. To undo: detach and delete PulseDeploy, and delete the
# pulse-ec2 role and instance profile.
set -euo pipefail
ACCT=$(aws sts get-caller-identity --query Account --output text)

aws iam create-role --role-name pulse-ec2 --assume-role-policy-document '{
  "Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
aws iam attach-role-policy --role-name pulse-ec2 --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam put-role-policy --role-name pulse-ec2 --policy-name pulse-ops --policy-document "{
  \"Version\":\"2012-10-17\",\"Statement\":[
    {\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:PutObject\"],\"Resource\":\"arn:aws:s3:::pulse-ops-*/*\"},
    {\"Effect\":\"Allow\",\"Action\":[\"ssm:GetParameter\"],\"Resource\":\"arn:aws:ssm:ap-south-1:${ACCT}:parameter/pulse/*\"}]}"
aws iam create-instance-profile --instance-profile-name pulse-ec2 >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name pulse-ec2 --role-name pulse-ec2

cat > /tmp/pulse-deploy.json <<EOF
{"Version":"2012-10-17","Statement":[
  {"Sid":"Bucket","Effect":"Allow","Action":["s3:CreateBucket","s3:PutBucketPublicAccessBlock","s3:PutLifecycleConfiguration","s3:ListBucket","s3:GetObject","s3:PutObject"],
   "Resource":["arn:aws:s3:::pulse-ops-*","arn:aws:s3:::pulse-ops-*/*"]},
  {"Sid":"Launch","Effect":"Allow","Action":"ec2:RunInstances","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"ec2:InstanceType":"t4g.small","aws:RequestTag/product":"pulse"}}},
  {"Sid":"LaunchParts","Effect":"Allow","Action":"ec2:RunInstances","Resource":["arn:aws:ec2:ap-south-1::image/*","arn:aws:ec2:ap-south-1:${ACCT}:subnet/*","arn:aws:ec2:ap-south-1:${ACCT}:network-interface/*","arn:aws:ec2:ap-south-1:${ACCT}:security-group/*","arn:aws:ec2:ap-south-1:${ACCT}:volume/*"]},
  {"Sid":"Address","Effect":"Allow","Action":"ec2:AllocateAddress","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:elastic-ip/*"},
  {"Sid":"Associate","Effect":"Allow","Action":"ec2:AssociateAddress","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"aws:ResourceTag/product":"pulse"}}},
  {"Sid":"AssociateEip","Effect":"Allow","Action":"ec2:AssociateAddress","Resource":["arn:aws:ec2:ap-south-1:${ACCT}:elastic-ip/*","arn:aws:ec2:ap-south-1:${ACCT}:network-interface/*"]},
  {"Sid":"TagOnCreateOnly","Effect":"Allow","Action":"ec2:CreateTags","Resource":["arn:aws:ec2:ap-south-1:${ACCT}:instance/*","arn:aws:ec2:ap-south-1:${ACCT}:volume/*","arn:aws:ec2:ap-south-1:${ACCT}:elastic-ip/*"],
   "Condition":{"StringEquals":{"ec2:CreateAction":["RunInstances","AllocateAddress"]}}},
  {"Sid":"PassServerRole","Effect":"Allow","Action":"iam:PassRole","Resource":"arn:aws:iam::${ACCT}:role/pulse-ec2"},
  {"Sid":"Settings","Effect":"Allow","Action":["ssm:PutParameter","ssm:GetParameter"],"Resource":"arn:aws:ssm:ap-south-1:${ACCT}:parameter/pulse/*"},
  {"Sid":"Commands","Effect":"Allow","Action":"ssm:SendCommand","Resource":["arn:aws:ssm:ap-south-1::document/AWS-RunShellScript","arn:aws:ec2:ap-south-1:${ACCT}:instance/*"],
   "Condition":{"StringEqualsIfExists":{"ssm:resourceTag/product":"pulse"}}},
  {"Sid":"CommandResults","Effect":"Allow","Action":["ssm:GetCommandInvocation","ssm:ListCommandInvocations"],"Resource":"*"},
  {"Sid":"Edge","Effect":"Allow","Action":["cloudfront:CreateCachePolicy","cloudfront:ListCachePolicies","cloudfront:CreateDistribution","cloudfront:GetDistribution","cloudfront:TagResource"],"Resource":"*"}
]}
EOF
aws iam create-policy --policy-name PulseDeploy --policy-document file:///tmp/pulse-deploy.json >/dev/null
aws iam attach-user-policy --user-name agent-ops --policy-arn arn:aws:iam::${ACCT}:policy/PulseDeploy
echo "Done: role pulse-ec2 and policy PulseDeploy are in place. Tell Claude to go on."
