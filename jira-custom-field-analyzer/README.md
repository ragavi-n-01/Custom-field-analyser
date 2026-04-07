# Jira Custom Field Analyzer — Forge App

AI-powered analysis of all Jira custom fields using GPT-4o.

---

## 📋 Prerequisites

- Node.js 18+
- Forge CLI: `npm install -g @forge/cli`
- Logged in: `forge login`
- An Atlassian site with Jira + Confluence
- An OpenAI API key (GPT-4o access)

---

## 🚀 Setup & Deployment

### 1. Install dependencies
```bash
npm install
```

### 2. Register the app (first time only)
```bash
forge register
```
> This will give you an App ID — replace `your-app-id` in `manifest.yml` with it.

### 3. Set the OpenAI API key as an encrypted Forge variable
```bash
forge variables set --encrypt OPENAI_API_KEY sk-your-openai-key-here
```
> ✅ This is stored securely. The UI does NOT ask for the key — it's picked up automatically from the environment.

### 4. Deploy the app
```bash
forge deploy
```

### 5. Install the app on your Jira site
```bash
forge install
```
> Choose your Atlassian site and select **Jira** as the product.

---

## 🎯 How to Use

1. Go to **Jira → Settings → Apps → Custom Field Analyzer**
2. Optionally check **"Upload to Confluence"** and select a space + page title
3. Click **🚀 Start Analysis**
4. Watch the progress bar (polls every 2.5s)
5. When done:
   - Browse results in the **tabbed table** (All / Bug / Story / Task / Sub-task / Feature)
   - Click **⬇️ Download Excel** for the multi-section spreadsheet
   - Click **📄 Open in Confluence** if you chose that option

---

## 📊 Excel Output

Single workbook with two sheets:

**Sheet 1: Field Analysis**
- 6 side-by-side sections: All, Bug, Story, Task, Sub-task, Feature
- Columns per section: Field Name | Field ID | Required/Not Required | Score | Field Type | AI Reason

**Sheet 2: Summary**
- Total field count
- Recommendations breakdown (Keep / Review / Cleanup / Rename)

---

## 🤖 AI Analysis Criteria (10 points)

1. Naming Convention
2. Reusability across projects
3. Redundancy detection
4. Context scope appropriateness
5. Field type appropriateness
6. Business value clarity
7. Cleanup candidate detection
8. Required field justification
9. Governance compliance
10. Overall quality score

Each field gets a **score 1–10** and a **recommendation**: `keep`, `review`, `cleanup`, or `rename`.

---

## 🔧 Updating the OpenAI Key

```bash
forge variables set --encrypt OPENAI_API_KEY sk-new-key-here
forge deploy
```

---

## 📁 Project Structure

```
jira-custom-field-analyzer/
├── manifest.yml          # App registration, permissions, queue
├── package.json          # Dependencies
├── src/
│   └── index.js          # Backend: resolver + queue worker
└── static/
    └── index.html        # Frontend UI (runs in Jira admin panel)
```

---

## ⚠️ Notes

- Analysis runs in a **Forge Queue** — no timeout risk even for 500+ fields
- Fields are sent to OpenAI in **batches of 50**
- Confluence page is **created or updated** (idempotent)
- The app requires the following scopes: `read:jira-work`, `read:jira-user`, `write:confluence-content`, `storage:app`
