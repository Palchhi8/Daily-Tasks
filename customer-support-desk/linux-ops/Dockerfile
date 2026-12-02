FROM node:20-alpine

# Install standard Linux troubleshooting utilities:
# iproute2 (ss), procps (ps), lsof, curl, bash, util-linux
RUN apk add --no-cache bash iproute2 procps lsof curl shadow

# Create dedicated non-root service account for Support Desk SLA Worker
RUN addgroup -S supportdesk && adduser -S supportdesk -G supportdesk -u 1001

# Prepare log and state directories
RUN mkdir -p /var/log/support-desk /var/lib/support-desk /opt/support-desk \
    && chown -R supportdesk:supportdesk /var/log/support-desk /var/lib/support-desk /opt/support-desk

WORKDIR /opt/support-desk
COPY sla-worker-api.js legacy-sla-poller.js run_troubleshoot_lab.sh ./
RUN sed -i 's/\r$//' /opt/support-desk/run_troubleshoot_lab.sh \
    && chmod +x /opt/support-desk/run_troubleshoot_lab.sh \
    && chown -R supportdesk:supportdesk /opt/support-desk

CMD ["/bin/bash", "/opt/support-desk/run_troubleshoot_lab.sh"]
