# syntax=docker/dockerfile:1
# Carrier image for the app builder: `COPY --from=<this image> /runtime-shim /opt/easier/runtime-shim`.
FROM public.ecr.aws/docker/library/golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o /out/runtime-shim ./cmd/runtime-shim

FROM scratch
COPY --from=builder /out/runtime-shim /runtime-shim
ENTRYPOINT ["/runtime-shim"]
