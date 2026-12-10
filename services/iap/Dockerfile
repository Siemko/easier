# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/easier-iap ./cmd/easier-iap

FROM oven/bun:1-alpine
COPY --from=builder /out/easier-iap /easier-iap
EXPOSE 8080
ENTRYPOINT ["/easier-iap"]
