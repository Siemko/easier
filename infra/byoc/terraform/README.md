# Easier BYOC Terraform Module

Customer-facing Terraform bootstrap module implementing [RFC-001](../../../docs/rfc/RFC-001-data-plane-and-byoc.md):

- Cross-Account `EasierControlPlaneRole` (`ExternalId` + IAM Permissions Boundary + explicit `Deny` on reading app secrets)
- Environment KMS key, private S3 bucket, EFS file system, ECR repository, ECS cluster, and ARM64 CodeBuild project
- Go IAP (`easier-iap`) behind ALB with wildcard ACM TLS certificate
- 3 selectable VPC/Egress presets (`lite-proxy`, `air-gapped`, `existing-vpc`)
- Optional Aurora Serverless v2 (`0 ACU`) PostgreSQL module
