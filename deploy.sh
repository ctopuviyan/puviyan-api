#!/bin/bash

# Deployment script for Puviyan API
# Usage: ./deploy.sh [stage|prod]

set -e

ENVIRONMENT=$1

if [ -z "$ENVIRONMENT" ]; then
  echo "❌ Error: Environment not specified"
  echo "Usage: ./deploy.sh [stage|prod]"
  exit 1
fi

if [ "$ENVIRONMENT" != "stage" ] && [ "$ENVIRONMENT" != "prod" ]; then
  echo "❌ Error: Invalid environment. Use 'stage' or 'prod'"
  exit 1
fi

echo "🚀 Starting deployment to $ENVIRONMENT..."

# Check if required files exist
if [ "$ENVIRONMENT" == "stage" ]; then
  ENV_FILE=".env.stage"
  SERVICE_ACCOUNT="service-account-stage.json"
  PROJECT_ID="puviyan-stage"
  SERVICE_NAME="puviyan-api-staging"
  PARTNER_TREE_PHOTO_BUCKET="${PARTNER_TREE_PHOTO_BUCKET:-puviyan-stage-partner-tree-photos}"
  PARTNER_ADMIN_API_BASE_URL="${PARTNER_ADMIN_API_BASE_URL:-https://puviyan-partner-api-stage-sbkl4nndtq-el.a.run.app/api/v1/partner-app/v2}"
  STAGE_AI_ENV=",PLANTING_AI_ENABLED=false,PARTNER_ADMIN_API_BASE_URL=$PARTNER_ADMIN_API_BASE_URL"
elif [ "$ENVIRONMENT" == "prod" ]; then
  ENV_FILE=".env.production"
  SERVICE_ACCOUNT="service-account-prod.json"
  PROJECT_ID="puviyan-prod"
  SERVICE_NAME="puviyan-api-prod"
  STAGE_AI_ENV=""
  if [ -n "${PARTNER_ADMIN_API_BASE_URL:-}" ]; then
    STAGE_AI_ENV=",PARTNER_ADMIN_API_BASE_URL=$PARTNER_ADMIN_API_BASE_URL"
  fi
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "❌ Error: $ENV_FILE not found"
  exit 1
fi

if [ ! -f "$SERVICE_ACCOUNT" ]; then
  echo "❌ Error: $SERVICE_ACCOUNT not found"
  exit 1
fi

echo "✅ Environment files verified"

# Load environment variables from env file
set -a
source "$ENV_FILE"
set +a

# Install dependencies
echo "📦 Installing dependencies..."
npm install --production

# Run tests (optional)
# echo "🧪 Running tests..."
# npm test

# Deploy based on platform
echo "🚀 Deploying to $ENVIRONMENT..."

# If using Google Cloud Run
if command -v gcloud &> /dev/null; then
  echo "Deploying to Cloud Run..."
  
  gcloud run deploy "$SERVICE_NAME" \
    --source . \
    --platform managed \
    --region asia-south1 \
    --project $PROJECT_ID \
    --update-env-vars NODE_ENV=$ENVIRONMENT,FIREBASE_PROJECT_ID=$FIREBASE_PROJECT_ID,PARTNER_FIREBASE_PROJECT_ID=$PARTNER_FIREBASE_PROJECT_ID,ORG_INVITE_CODE_SALT=$ORG_INVITE_CODE_SALT,PARTNER_PORTAL_URL=$PARTNER_PORTAL_URL,SMTP_HOST=$SMTP_HOST,SMTP_PORT=$SMTP_PORT,SMTP_SECURE=$SMTP_SECURE,SMTP_USER=$SMTP_USER,SMTP_PASSWORD=$SMTP_PASSWORD,PARTNER_TREE_PHOTO_BUCKET=$PARTNER_TREE_PHOTO_BUCKET$STAGE_AI_ENV \
    --allow-unauthenticated \
    --max-instances 10 \
    --memory 512Mi \
    --timeout 60
    
  echo "✅ Deployed to Cloud Run"
fi

# If using App Engine
# gcloud app deploy --project $PROJECT_ID --version $ENVIRONMENT

# If using Firebase Functions
# firebase deploy --only functions --project $PROJECT_ID

echo "✅ Deployment to $ENVIRONMENT completed successfully!"
echo "🔗 Check your deployment at: https://console.cloud.google.com/run?project=$PROJECT_ID"
