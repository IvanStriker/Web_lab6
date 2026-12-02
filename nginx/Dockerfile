FROM nginx:stable-alpine
RUN apk add --no-cache openssl
COPY --chmod=755 15-local-tls.sh /docker-entrypoint.d/
