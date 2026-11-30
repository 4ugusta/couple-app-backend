#!/bin/bash
# One time, run by Augusta in AWS CloudShell, as an admin. 30 Nov 2026.
#
# Lets the agent key (agent-ops) run ONE kind of temporary server for the Play store screenshots: Android 14 in a
# container (redroid) on a c7g.2xlarge Graviton server in Mumbai, tagged product=pulse-shots when it is launched.
# The agent can launch it, run commands on it and terminate it; it cannot tag, command or stop any other server
# (tags are allowed only while launching). The server runs as the existing pulse-ec2 role.
#
#   bash grant-shots.sh            # adds the policy PulseShots to agent-ops
#   bash grant-shots.sh revoke     # removes it again when the screenshots are done
set -euo pipefail
ACCT=$(aws sts get-caller-identity --query Account --output text)
ARN="arn:aws:iam::${ACCT}:policy/PulseShots"

if [ "${1:-}" = "revoke" ]; then
  aws iam detach-user-policy --user-name agent-ops --policy-arn "$ARN"
  aws iam delete-policy --policy-arn "$ARN"
  echo "Done: PulseShots removed from agent-ops."
  exit 0
fi

cat > /tmp/pulse-shots.json <<EOF
{"Version":"2012-10-17","Statement":[
  {"Sid":"LaunchShotsServer","Effect":"Allow","Action":"ec2:RunInstances","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"ec2:InstanceType":"c7g.2xlarge","aws:RequestTag/product":"pulse-shots"}}},
  {"Sid":"LaunchParts","Effect":"Allow","Action":"ec2:RunInstances","Resource":["arn:aws:ec2:ap-south-1::image/*","arn:aws:ec2:ap-south-1:${ACCT}:subnet/*","arn:aws:ec2:ap-south-1:${ACCT}:network-interface/*","arn:aws:ec2:ap-south-1:${ACCT}:security-group/*","arn:aws:ec2:ap-south-1:${ACCT}:volume/*"]},
  {"Sid":"TagOnLaunchOnly","Effect":"Allow","Action":"ec2:CreateTags","Resource":["arn:aws:ec2:ap-south-1:${ACCT}:instance/*","arn:aws:ec2:ap-south-1:${ACCT}:volume/*"],
   "Condition":{"StringEquals":{"ec2:CreateAction":"RunInstances"}}},
  {"Sid":"PassServerRole","Effect":"Allow","Action":"iam:PassRole","Resource":"arn:aws:iam::${ACCT}:role/pulse-ec2"},
  {"Sid":"RunOnShotsServer","Effect":"Allow","Action":"ssm:SendCommand","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"ssm:resourceTag/product":"pulse-shots"}}},
  {"Sid":"ShellDocument","Effect":"Allow","Action":"ssm:SendCommand","Resource":"arn:aws:ssm:ap-south-1::document/AWS-RunShellScript"},
  {"Sid":"EndShotsServer","Effect":"Allow","Action":"ec2:TerminateInstances","Resource":"arn:aws:ec2:ap-south-1:${ACCT}:instance/*",
   "Condition":{"StringEquals":{"aws:ResourceTag/product":"pulse-shots"}}}
]}
EOF
aws iam create-policy --policy-name PulseShots --policy-document file:///tmp/pulse-shots.json >/dev/null
aws iam attach-user-policy --user-name agent-ops --policy-arn "$ARN"
echo "Done: PulseShots is on agent-ops. Tell Claude to go on. Remove it later with: bash grant-shots.sh revoke"
