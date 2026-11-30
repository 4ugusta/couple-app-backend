#!/bin/bash
# One time, run by Augusta in AWS CloudShell, as an admin. 30 Nov 2026.
#
# Lets the agent key (agent-ops) run ONE kind of temporary server for the Play store screenshots: Android 14 in a
# container (redroid) on a c7g.2xlarge Graviton server in Mumbai, from one named Ubuntu image, tagged
# product=pulse-shots when it is launched. The agent can launch it, run commands on it and terminate it; it cannot
# tag, command or stop any other server (tags are allowed only while launching).
#
# The server gets its own role, pulse-shots-ec2: Systems Manager, plus read and write in the shots/ folder of the
# Pulse bucket and nothing else. It never sees the production settings (/pulse/*) or the backups (security
# review, 30 Nov 2026), because it runs a container image from Docker Hub. Launches must use IMDSv2 with a hop
# limit of 1, so containers on the server cannot reach the role's credentials at all.
#
#   bash grant-shots.sh <bucket> <ami-id>   # adds the role and the policy PulseShots (safe to run again)
#   bash grant-shots.sh revoke     # removes both when the screenshots are done
set -euo pipefail
ACCT=$(aws sts get-caller-identity --query Account --output text)
ARN="arn:aws:iam::${ACCT}:policy/PulseShots"

if [ "${1:-}" = "revoke" ]; then
  aws iam detach-user-policy --user-name agent-ops --policy-arn "$ARN" 2>/dev/null || true
  for v in $(aws iam list-policy-versions --policy-arn "$ARN" --query 'Versions[?!IsDefaultVersion].VersionId' --output text 2>/dev/null); do
    aws iam delete-policy-version --policy-arn "$ARN" --version-id "$v"; done
  aws iam delete-policy --policy-arn "$ARN" 2>/dev/null || true
  aws iam remove-role-from-instance-profile --instance-profile-name pulse-shots-ec2 --role-name pulse-shots-ec2 2>/dev/null || true
  aws iam delete-instance-profile --instance-profile-name pulse-shots-ec2 2>/dev/null || true
  aws iam detach-role-policy --role-name pulse-shots-ec2 --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore 2>/dev/null || true
  aws iam delete-role-policy --role-name pulse-shots-ec2 --policy-name shots-folder 2>/dev/null || true
  aws iam delete-role --role-name pulse-shots-ec2 2>/dev/null || true
  echo "Done: PulseShots and the pulse-shots-ec2 role are removed."
  exit 0
fi

BUCKET="$1"; IMAGE="$2"   # one Canonical Ubuntu image: IAM sees Canonical's public images under the owner alias
                          # "amazon", not 099720109477, so an owner condition cannot pin them (found 30 Nov 2026)
if ! aws iam get-role --role-name pulse-shots-ec2 >/dev/null 2>&1; then
  aws iam create-role --role-name pulse-shots-ec2 --assume-role-policy-document '{
    "Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws iam attach-role-policy --role-name pulse-shots-ec2 --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
  aws iam create-instance-profile --instance-profile-name pulse-shots-ec2 >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name pulse-shots-ec2 --role-name pulse-shots-ec2
fi
# AmazonSSMManagedInstanceCore also allows reading SSM parameters; the explicit deny keeps /pulse/env and the Play
# key out of reach of this server (security review, 30 Nov 2026).
aws iam put-role-policy --role-name pulse-shots-ec2 --policy-name shots-folder --policy-document "{
  \"Version\":\"2012-10-17\",\"Statement\":[
    {\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:PutObject\"],\"Resource\":\"arn:aws:s3:::${BUCKET}/shots/*\"},
    {\"Effect\":\"Deny\",\"Action\":[\"ssm:GetParameter\",\"ssm:GetParameters\",\"ssm:GetParametersByPath\",\"ssm:GetParameterHistory\",\"kms:Decrypt\"],\"Resource\":\"*\"}]}"

cat > /tmp/pulse-shots.json <<EOF
{"Version":"2012-10-17","Statement":[
  {"Sid":"LaunchShotsServer","Effect":"Allow","Action":"ec2:RunInstances","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"ec2:InstanceType":"c7g.2xlarge","aws:RequestTag/product":"pulse-shots","ec2:MetadataHttpTokens":"required"},
                "NumericLessThanEquals":{"ec2:MetadataHttpPutResponseHopLimit":"1"}}},
  {"Sid":"ThisImageOnly","Effect":"Allow","Action":"ec2:RunInstances","Resource":"arn:aws:ec2:ap-south-1::image/${IMAGE}"},
  {"Sid":"LaunchParts","Effect":"Allow","Action":"ec2:RunInstances","Resource":["arn:aws:ec2:ap-south-1:${ACCT}:subnet/*","arn:aws:ec2:ap-south-1:${ACCT}:network-interface/*","arn:aws:ec2:ap-south-1:${ACCT}:security-group/*","arn:aws:ec2:ap-south-1:${ACCT}:volume/*"]},
  {"Sid":"TagOnLaunchOnly","Effect":"Allow","Action":"ec2:CreateTags","Resource":["arn:aws:ec2:ap-south-1:${ACCT}:instance/*","arn:aws:ec2:ap-south-1:${ACCT}:volume/*"],
   "Condition":{"StringEquals":{"ec2:CreateAction":"RunInstances"}}},
  {"Sid":"PassShotsRoleOnly","Effect":"Allow","Action":"iam:PassRole","Resource":"arn:aws:iam::${ACCT}:role/pulse-shots-ec2"},
  {"Sid":"RunOnShotsServer","Effect":"Allow","Action":"ssm:SendCommand","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"ssm:resourceTag/product":"pulse-shots"}}},
  {"Sid":"ShellDocument","Effect":"Allow","Action":"ssm:SendCommand","Resource":"arn:aws:ssm:ap-south-1::document/AWS-RunShellScript"},
  {"Sid":"EndShotsServer","Effect":"Allow","Action":"ec2:TerminateInstances","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"aws:ResourceTag/product":"pulse-shots"}}}
]}
EOF
if aws iam get-policy --policy-arn "$ARN" >/dev/null 2>&1; then
  for v in $(aws iam list-policy-versions --policy-arn "$ARN" --query 'Versions[?!IsDefaultVersion].VersionId' --output text); do
    aws iam delete-policy-version --policy-arn "$ARN" --version-id "$v"; done
  aws iam create-policy-version --policy-arn "$ARN" --policy-document file:///tmp/pulse-shots.json --set-as-default >/dev/null
else
  aws iam create-policy --policy-name PulseShots --policy-document file:///tmp/pulse-shots.json >/dev/null
fi
aws iam attach-user-policy --user-name agent-ops --policy-arn "$ARN"
echo "Done: PulseShots is on agent-ops with its own server role. Tell Claude to go on. Remove later: bash grant-shots.sh revoke"
