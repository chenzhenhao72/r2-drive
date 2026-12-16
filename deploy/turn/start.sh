#!/bin/bash
# The public relay address exists only inside this disposable network namespace.
# Both relay candidates can talk locally; no TURN user can send to arbitrary hosts.
set -euo pipefail
image=sha256:1d5c9cef245974029bf10d77df9be42960274b024dc3890bb1fe2af639285af0
name=self-storage-turn
[[ $(docker image inspect -f '{{.Id}} {{.Os}}/{{.Architecture}}' "$image") == "$image linux/amd64" ]]
[[ $(docker network inspect -f '{{index .Labels "io.r2drive.turn"}}' "$name") == managed ]]
if docker container inspect "$name" >/dev/null 2>&1; then
  [[ $(docker container inspect -f '{{index .Config.Labels "io.r2drive.turn"}}' "$name") == managed ]]
  docker rm -f "$name" >/dev/null
fi
bind=$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1);exit}}')
[[ $bind =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
id=$(docker run -d --name "$name" --label io.r2drive.turn=managed --network "$name" \
  --publish "$bind:3478:3478/udp" --publish "$bind:3478:3478/tcp" --publish "$bind:5349:5349/tcp" \
  --user 63978:63978 --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges --read-only --pids-limit 64 --memory 128m \
  --tmpfs /tmp:rw,noexec,nosuid,size=4m,mode=1777 --mount type=bind,src=/etc/self-storage-turn,dst=/relay,readonly \
  --log-driver local --log-opt max-size=1m --log-opt max-file=2 --entrypoint /bin/sh "$image" -ec '
  n=0; until grep -Fq "192.0.2.42" /proc/net/fib_trie; do n=$((n+1)); [ "$n" -lt 60 ]; sleep 1; done
  exec /usr/bin/turnserver -c /relay/turn.conf --listening-ip="$(hostname -i | cut -d" " -f1)"')
trap 'docker stop -t 3 "$id" >/dev/null 2>&1 || true' EXIT
pid=$(docker container inspect -f '{{.State.Pid}}' "$id")
[[ $pid =~ ^[1-9][0-9]*$ && "$(readlink /proc/"$pid"/ns/net)" != "$(readlink /proc/self/ns/net)" ]]
ns=(nsenter --target "$pid" --net)
"${ns[@]}" tc qdisc replace dev eth0 root tbf rate 2mbit burst 64kb latency 400ms
"${ns[@]}" tc qdisc add dev eth0 handle ffff: ingress
"${ns[@]}" tc filter add dev eth0 parent ffff: protocol ip matchall action police rate 2mbit burst 128kb drop
"${ns[@]}" ip addr add 192.0.2.42/32 dev lo
[[ $(docker wait "$id") == 0 ]]
