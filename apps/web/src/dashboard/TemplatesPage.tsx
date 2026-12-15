/** The Templates page: the gallery, and the same templates from the terminal and from an AI agent. */
import { useNavigate } from "@solidjs/router";
import { TemplateGallery } from "./TemplateGallery.tsx";
import { CodeLine, PageHeader } from "./ui.tsx";

export function TemplatesPage() {
  const navigate = useNavigate();
  return (
    <div class="ui-page">
      <PageHeader
        title="Templates"
        description="Small working apps to start from. Deploy gives you a private copy at its own address; share it when you're ready, and edit it like any app."
      />
      <TemplateGallery onDeployed={(app) => navigate(`/apps/${app.id}`)} />
      <section class="tpl-elsewhere" aria-labelledby="tpl-elsewhere-title">
        <h2 class="tpl-elsewhere-title" id="tpl-elsewhere-title">
          From your terminal or AI agent
        </h2>
        <p class="ui-muted">Write a template into a folder to edit, then deploy it:</p>
        <CodeLine code="easier init prototype --deploy" what="init command" />
        <p class="ui-muted">
          Agents connected with the Easier MCP server can call <code>list_templates</code> and <code>deploy_template</code>.
        </p>
      </section>
    </div>
  );
}
