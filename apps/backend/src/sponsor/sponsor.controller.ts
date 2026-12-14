import { Body, Controller, Get, HttpCode, Inject, Post, Req } from "@nestjs/common";
import { clientIp, type IpRequest } from "../clientIp";
import { SponsorService } from "./sponsor.service";

/** Gas-free confirming for payees: the deal page's two calls, paid by Aftercall's relayer. */
@Controller("sponsor")
export class SponsorController {
  constructor(@Inject(SponsorService) private readonly sponsor: SponsorService) {}

  /** Whether it's on, and for which network and contract. */
  @Get()
  info() {
    return this.sponsor.info();
  }

  /** The payee's signed delegate action, base64 borsh. Only `signedDelegate` is read. */
  @Post()
  @HttpCode(200)
  relay(@Body() body: { signedDelegate?: unknown }, @Req() req: IpRequest) {
    return this.sponsor.relay(body?.signedDelegate, clientIp(req));
  }
}
