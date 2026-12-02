{{- define "arcadia.name" -}}{{ .Chart.Name }}{{- end -}}
{{- define "arcadia.fullname" -}}{{ .Release.Name }}-{{ .Chart.Name }}{{- end -}}
{{- define "arcadia.labels" -}}
app.kubernetes.io/name: {{ include "arcadia.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}
{{- define "arcadia.backendEnv" -}}
- name: ARCADIA_DATABASE_URL
  value: postgresql+asyncpg://arcadia:$(POSTGRES_PASSWORD)@{{ include "arcadia.fullname" . }}-postgres:5432/arcadia
- name: ARCADIA_REDIS_URL
  value: redis://{{ include "arcadia.fullname" . }}-redis:6379/0
envFrom:
- configMapRef:
    name: {{ include "arcadia.fullname" . }}-env
- secretRef:
    name: {{ include "arcadia.fullname" . }}-secrets
{{- end -}}
